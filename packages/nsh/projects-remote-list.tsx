import { unique } from 'radashi';
import { batch, cleanup, colorScheme, computed, effect, host, keyboardFrame, Overlay, Picker, platform, safeArea, Scroll, signal, Storage, Text, token, untracked, View, type Signal } from 'nsh';
import { Button } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { showNativeConfirm } from './confirm-dialog';
import { NativeActionMenuButton, showNativeActionSheet, supportsAnchoredActionMenu, type NativeActionMenuItem } from './native-action-menu';
import { Icon } from './Icon';
import { nativeAppearance, nativeDensity } from './appearance';
import { androidFlatSurface } from './glass-surface';
import { t } from './i18n';
import { id, nameOf, record, text } from './model';
import { wideLayout } from './wide-layout';
import { rowSelected } from './wide-selection';
import { sessionSelectionKey } from './wide-shell';
import { configuredProjectIcon, projectHomeControl, projectHomeDensityGeometry, projectHomeDivider, projectHomeGeometry, projectHomeSurface, resolvePinnedSessionCheckout } from './projects-presentation';
import { projectChevronStyle, ProjectsCollapsible } from './projects-collapsible';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { createRemoteProjectActivityTracker, createRemoteProjectCatalog, readRemoteSessionPage, REMOTE_CATALOG_PREWARM_FRESH_MS, remoteCatalogCacheScope, remoteProjectCatalogCache, type RemoteProjectDraftTarget, type RemoteProjectEntry, type RemoteProjectSessionTarget } from './projects-remote-catalog';
import { bindRemoteRequest, observeRemoteCatalog, query, type RemoteRuntimeTarget } from './runtime';
import { formatRelativeShort } from '../ui/src/lib/time-format-core';
import { NativeSheet } from './native-sheet';
import { NativeToast, type ToastMessage } from './error-notice';
import { ProjectsTaskCard, taskProjectIconColor, type TaskRailAction } from './projects-task-card';
import { ProjectsPagination, ProjectsPinnedSubtitle, ProjectsRenameSheet, ProjectsSidebarTrailingStatus, ProjectsSidebarUnreadDot, projectsSidebarRowInset } from './projects-task-presentation';
import { NativeProjectIcon } from './projects-icon';
import { resolveMobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import { readRemoteTaskRunStartedAt, type RemoteHostSummaries } from '../ui/src/lib/remote-projects/summaries';
import { locationSessionKey } from '../ui/src/lib/remote-projects/location';
import { parseRemoteProject, type RemoteProject } from '../ui/src/lib/remote-projects/types';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { orderProjectsById, sortProjectEntries } from '../ui/src/lib/projectOrder';
import type { ProjectEntry } from '../ui/src/lib/api/types';
import { formatWorktreeFooterLabel } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { ProjectsSessionIndicator } from './projects-attention-indicator';
import { archiveWorktreeSessions, createWorktreeForm, requestWorktree } from './projects-worktree-form';
import { NativeWorktreeFields } from './projects-worktree-fields';
import { SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, settingsAction } from './settings-controls';
import { settingsProjectColors, settingsProjectIcons } from './settings-projects-core';
import { ProjectWorkspaceFields } from './settings-projects-workspace';
import { listWorkspaceDirectory, sameWorkspacePaths } from './settings-projects-workspace-core';
import { app, epoch, prefetchSessionHistory, subscribeRemoteSessionActivity, swarmStatus } from './state';
import { createProjectsSessionDrag, sessionDragHandlers, type ProjectsOrderScroll, type ProjectsSessionDragProjection, type ProjectsSessionGeometry } from './projects-order-touch';
import { createSessionListMotion, SessionListAnimatedRow } from './session-list-motion';
import { buildSessionReorderMutation, orderScopedSessions, remoteOrderScopeKey } from './session-order';
import {
  resolveSessionListSourceDeviceLabel,
  resolveVerifiedSourceDeviceName,
} from './session-source-device';
import { isSwarmRemoteTarget } from './swarm-catalog-client';
import { isMobileSwarmSelected } from './mobile-swarm-home';
import { createMobileSwarmCatalogController, type MobileSwarmCatalogPhase } from './mobile-swarm-controller';
import { createSessionTitleGeneratingSignal } from './session-title-generation';
import { followRemoteSmartSessionTitle, requestSmartSessionTitle } from './session-title-actions';
import { NativeShimmerText } from './text-motion';
import { createDebouncedCallback, createRuntimeEvent, createScopeLane, createStore, createTimeout } from './kit';

const dimensions = computed(() => projectHomeDensityGeometry(nativeAppearance.current()?.padding, platform.os));
const muted = () => String(token('muted-foreground')), dark = () => colorScheme() === 'dark';
const sameTarget = (a: RemoteRuntimeTarget | undefined, b: RemoteRuntimeTarget) =>
  !!a &&
  a.hubId === b.hubId &&
  a.hostId === b.hostId &&
  a.instanceId === b.instanceId &&
  ((isSwarmRemoteTarget(a) && isSwarmRemoteTarget(b)) || a.scopeGeneration === b.scopeGeneration);
const cancelAction = () => ({ id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' as const });
const showSheet = (title: string, actions: Array<{ id: string; label: string; role?: 'destructive' | 'cancel' }>) => showNativeActionSheet({ title, items: actions.filter(a => a.role !== 'cancel').map(a => ({ id: a.id, label: a.label, role: a.role === 'destructive' ? 'destructive' : 'default' })) });
const confirmAction = (title: string, description: string, id: string, label: string) => showNativeConfirm({ title, description, actions: [cancelAction(), { id, label, role: 'destructive' }] });

function createLegacyRemoteProjectsList(active: () => boolean, archived = () => false, options?: { requireLifecycleActive?: boolean }) {
  const lane = createScopeLane({ active, ...(options?.requireLifecycleActive !== undefined ? { requireLifecycleActive: options.requireLifecycleActive } : {}) }), revision = signal(0), layoutError = signal<ToastMessage | null>(null);
  let seq = 0, collapseSeq = 0, layoutWrites = Promise.resolve(), stopCatalog: (() => void) | undefined, stopCacheSub: (() => void) | undefined, observedScopeKey = '', observedHub: string | undefined;
  let activeCacheScope: string | null = null, activeCacheLease: string | null = null, hydrating = false;
  let pendingBackgroundInvalidation = false;
  const currentConnection = () => (typeof app.connection === 'function' ? app.connection() : null);
  const storageApi = typeof Storage?.getItem === 'function' ? Storage : undefined;
  const projectStates = new Map<string, ReturnType<ReturnType<typeof createRemoteProjectCatalog>['projectState']>>();
  const collapsedSignals = new Map<string, Signal<boolean | undefined>>(), optimisticCollapsed = new Map<string, { value: boolean; seq: number }>();
  const resolvedCollapsed = (projectId: string): boolean | undefined => {
    const pending = optimisticCollapsed.get(projectId);
    if (pending !== undefined) return pending.value;
    return lane.displayCurrent() ? catalog.layout()?.collapsed[projectId] : undefined;
  };
  const collapsedSlot = (projectId: string) => {
    let slot = collapsedSignals.get(projectId);
    if (!slot) { slot = signal<boolean | undefined>(untracked(() => resolvedCollapsed(projectId))); collapsedSignals.set(projectId, slot); }
    return slot;
  };
  const syncCollapsedSignals = () => {
    if (!collapsedSignals.size) return;
    batch(() => {
      for (const [projectId, slot] of collapsedSignals) {
        const next = resolvedCollapsed(projectId);
        if (!Object.is(untracked(slot), next)) slot.set(next);
      }
    });
  };
  const catalog = createRemoteProjectCatalog(kind => {
    syncCollapsedSignals();
    if (kind === 'collapse') return;
    projectStates.clear();
    if (!hydrating && activeCacheScope && lane.current()) {
      const snap = catalog.exportSnapshot();
      if (snap) remoteProjectCatalogCache.write(activeCacheScope, snap, { lease: activeCacheLease, storage: storageApi });
    }
    revision.set(++seq);
  });

  const entries = computed(() => { revision(); return lane.displayCurrent() ? catalog.entries() : []; });
  const layout = computed(() => { revision(); return lane.displayCurrent() ? catalog.layout() : null; });
  const sortOrder = computed(() => { revision(); return lane.displayCurrent() ? catalog.sortOrder() : undefined; });
  const orderProjects = <T extends ProjectEntry>(ps: T[]) => {
    const ordered = orderProjectsById(ps, layout()?.order);
    return sortProjectEntries(sortOrder() === 'recent' ? ordered.map(p => ({ ...p, lastOpenedAt: Math.max(p.lastOpenedAt ?? 0, catalog.activityAt(p.id)) })) : ordered, sortOrder());
  };
  const orderedEntries = computed(() => orderProjects(entries().map(e => ({ ...e.project, entry: e }))).map(i => i.entry));
  const scheduleRefresh = createDebouncedCallback(() => { if (lane.current()) void catalog.refresh(false); }, 150);
  const invalidate = () => {
    catalog.invalidate();
    if (lane.current()) scheduleRefresh.run();
    else pendingBackgroundInvalidation = true;
  };

  createRuntimeEvent({ events: ['reconnected', 'yuri:event-stream-ready', 'yuri:projects-changed', 'yuri:project-order-changed'], active: lane.displayCurrent }, invalidate);
  if (typeof subscribeRemoteSessionActivity === 'function') cleanup(subscribeRemoteSessionActivity(() => { invalidate(); }));
  effect(() => {
    const op = lane.lane(), scope = op?.scope, archive = archived();
    untracked(() => {
      scheduleRefresh.cancel();
      optimisticCollapsed.clear();
      stopCacheSub?.();
      stopCacheSub = undefined;
      if (op && scope) {
        const persistScope = remoteCatalogCacheScope(currentConnection() ?? { id: scope.hostID }, archive);
        activeCacheScope = persistScope;
        activeCacheLease = scope.lease;
        const cached = persistScope ? remoteProjectCatalogCache.peek(persistScope) : undefined;
        const seedLive = Boolean(cached && cached.lease !== null && cached.lease === scope.lease);
        const needRefresh = pendingBackgroundInvalidation;
        pendingBackgroundInvalidation = false;
        const seedFresh = Boolean(!needRefresh && seedLive && cached && Date.now() - cached.updatedAt < REMOTE_CATALOG_PREWARM_FRESH_MS);
        hydrating = true;
        try {
          catalog.bind({
            cacheKey: JSON.stringify([scope.hostID, scope.lease]),
            ...(cached ? { seed: { snapshot: cached.snapshot, live: seedLive, fresh: seedFresh } } : {}),
            archived: archive,
            current: op.current,
            readCatalog: () => op.request('/api/hosts'),
            connectHost: hostId => op.request(`/api/hosts/${encodeURIComponent(hostId)}/connect`, 'POST'),
            readLayout: () => op.request('/api/config/settings'),
            promote: activity => op.request('/api/config/settings', 'PUT', { promoteProjects: { activity } }),
            readPage: (t, p) => bindRemoteRequest(scope, t)(p),
            readSummary: t => bindRemoteRequest(scope, t)('/summaries'),
            readTaskIndex: t => bindRemoteRequest(scope, t)('/api/yuri/session-index'),
            readUnread: t => bindRemoteRequest(scope, t)('/api/yuri/session-unread'),
          });
        } finally {
          hydrating = false;
        }
        if (persistScope) {
          stopCacheSub = remoteProjectCatalogCache.subscribe(persistScope, entry => {
            if (!op.current()) return;
            const live = entry.lease !== null && entry.lease === scope.lease;
            const fresh = live && Date.now() - entry.updatedAt < REMOTE_CATALOG_PREWARM_FRESH_MS;
            hydrating = true;
            try { catalog.hydrateSnapshot(entry.snapshot, { live, fresh }); } finally { hydrating = false; }
          });
          if (!cached && storageApi) {
            void remoteProjectCatalogCache.hydrateFromStorage(persistScope, storageApi);
          }
        }
        syncCollapsedSignals();
      } else if (lane.displayCurrent()) {
        // Tab switch or temporary hide on the same connection: keep in-memory catalog warm
        // without notifying hidden views or tearing down the catalog state.
        catalog.suspend();
      } else {
        activeCacheScope = null;
        activeCacheLease = null;
        pendingBackgroundInvalidation = false;
        catalog.bind(undefined);
        syncCollapsedSignals();
      }
    });
  });
  const observationHub = computed(() => { revision(); return catalog.observationHub(); });
  effect(() => {
    const displayed = lane.displayCurrent();
    const op = lane.lane();
    const liveScope = op?.scope ?? (displayed && typeof app.runtimeScope === 'function' ? app.runtimeScope() : null);
    const hubId = displayed ? (observationHub() ?? observedHub) : undefined;
    untracked(() => {
      const nextScopeKey = liveScope ? `${liveScope.hostID}\0${liveScope.lease}` : '';
      if (!displayed || !liveScope || !hubId) {
        if (observedScopeKey || observedHub) {
          observedScopeKey = '';
          observedHub = undefined;
          stopCatalog?.();
          stopCatalog = undefined;
        }
        return;
      }
      if (nextScopeKey !== observedScopeKey || hubId !== observedHub) {
        observedScopeKey = nextScopeKey;
        observedHub = hubId;
        stopCatalog?.();
        stopCatalog = observeRemoteCatalog(liveScope, hubId, invalidate);
      }
    });
  });
  cleanup(() => { stopCacheSub?.(); stopCatalog?.(); catalog.bind(undefined); });

  const capture = (target: RemoteProjectDraftTarget['remote']) => {
    const op = lane.capture(), send = bindRemoteRequest(op.scope, target);
    return { ...op, request: async (path: string, method = 'GET', body?: unknown) => { if (!op.current()) throw new Error('page_operation_stale'); const r = await send(path, method, body); if (!op.current()) throw new Error('page_operation_stale'); return r; } };
  };
  function saveLayout(order: string[], collapsed: Record<string, boolean>) {
    const hubId = catalog.layoutHub(), op = lane.lane(); if (!hubId || !op?.current()) return false;
    layoutError.set(null);
    const collapseEntries = Object.entries(collapsed);
    const writeSeq = collapseEntries.length ? ++collapseSeq : 0;
    if (collapseEntries.length) {
      batch(() => {
        for (const [projectId, value] of collapseEntries) {
          optimisticCollapsed.set(projectId, { value, seq: writeSeq });
          collapsedSlot(projectId).set(value);
        }
      });
    }
    const releaseOptimistic = () => {
      let changed = false;
      for (const [projectId] of collapseEntries) {
        if (optimisticCollapsed.get(projectId)?.seq === writeSeq) { optimisticCollapsed.delete(projectId); changed = true; }
      }
      return changed;
    };
    layoutWrites = layoutWrites.then(async () => {
      if (!op.current() || catalog.layoutHub() !== hubId) { if (releaseOptimistic()) syncCollapsedSignals(); return; }
      const settings = record(await op.request('/api/config/settings', 'PUT', { hubProjectLayout: { hubId, order, collapsed } }));
      if (op.current()) {
        releaseOptimistic();
        catalog.acceptLayout(settings.hubProjectLayout, hubId, settings.projectOrderActivity);
      } else if (releaseOptimistic()) syncCollapsedSignals();
    }).catch(() => {
      if (releaseOptimistic()) syncCollapsedSignals();
      if (op.current()) layoutError.set({ kind: 'error', title: t('common.unavailable') });
    });
    return true;
  }
  const state = (key: string) => { revision(); let s = projectStates.get(key); if (!s) projectStates.set(key, s = catalog.projectState(key)); return s; };
  const taskRows = computed(() => {
    const isArchived = archived();
    return entries().flatMap(entry => {
      const snap = state(entry.key), target = entry.target; if (!target) return [];
      const pins = new Set(snap.summary?.pinnedSessionIds);
      const runningIds = new Set<string>();
      if (snap.online && snap.summary && !snap.summary.stale) {
        for (const dir of snap.summary.directories) {
          for (const s of dir.sessions) {
            const st = text(record(record(record(s.metadata).yuri).sessionStatus).type);
            if (st === 'busy' || st === 'retry') runningIds.add(s.id);
          }
        }
      }
      let sourceRows = snap.rows;
      if (!isArchived && snap.summary && snap.summary.directories.length > 0) {
        const merged = new Map(snap.taskRows.map(row => [row.id, row]));
        for (const row of snap.rows) {
          if (merged.has(row.id) || pins.has(row.id)) merged.set(row.id, row);
        }
        sourceRows = [...merged.values()];
      }
      return sourceRows.map(row => ({
        entry,
        row,
        pinned: pins.has(row.id),
        running: runningIds.has(row.id),
        unread: (snap.summary?.unread?.sessions[row.id]?.unreadCount ?? 0) > 0,
        key: locationSessionKey({ ...target, directory: row.directory }, row.id),
      }));
    });
  });
  const remoteActivityTracker = createRemoteProjectActivityTracker();
  const promoteWithRemoteBaseline = (localActivity: ReadonlyMap<string, number>) => {
    const activity = new Map(localActivity);
    const scopeKey = lane.lane()?.scope?.hostID ?? app.connection()?.id ?? '';
    const freshRemote = remoteActivityTracker.collect(
      scopeKey,
      entries().map(entry => {
        const snap = state(entry.key);
        return [entry.project.id, Math.max(snap.rows[0]?.activity ?? 0, snap.taskRows[0]?.activity ?? 0)] as const;
      }),
    );
    for (const [id, at] of freshRemote) activity.set(id, at);
    return catalog.promote(activity);
  };
  return {
    entries, orderedEntries, orderProjects, layout, layoutError, taskRows, state, capture, current: lane.current, promote: promoteWithRemoteBaseline,
    serverManagedOrder: () => { revision(); return catalog.serverManagedOrder(); },
    collapsed: (projectId: string) => collapsedSlot(projectId)(),
    canOrder: () => { revision(); return !!catalog.layoutHub() && (!sortOrder() || sortOrder() === 'manual'); },
    saveOrder: (order: string[]) => saveLayout(order, {}), setCollapsed: (projectId: string, collapsed: boolean) => saveLayout([], { [projectId]: collapsed }),
    refresh: catalog.refresh, more: catalog.more, worktree: catalog.worktree, checkout: catalog.checkout, draft: catalog.draft, search: catalog.search,
    searchProjects: (term: string) => { revision(); return catalog.searchProjects(term); },
    searchCurrent: (row: { key: string; draft: RemoteProjectDraftTarget }) => {
      revision();
      const latest = catalog.draft(row.key);
      return !!latest && sameTarget(latest.remote, row.draft.remote) && latest.project.id === row.draft.project.id && latest.project.path === row.draft.project.path;
    },
    ready: () => { revision(); return !lane.lane()?.scope || catalog.ready(); },
    open: (key: string, row: Parameters<typeof catalog.open>[1]) => catalog.open(key, row, state(key).rows),
    async reconnect(entry: RemoteProjectEntry) {
      const op = lane.capture(); if (!catalog.layoutHub() || !catalog.entries().includes(entry) || entry.host?.available === false) throw new Error('Remote project unavailable');
      if (entry.project.remoteState === 'remote-removed' && !entry.project.paths && entry.target) await capture(entry.target).request('/projects', 'POST', { path: entry.project.path, label: entry.project.label });
      else await op.request(`/api/hosts/${encodeURIComponent(entry.project.hostId)}/connect`, 'POST');
      if (op.current()) await catalog.refresh();
    },
    captureProjectClose(entry: RemoteProjectEntry) {
      const op = lane.capture();
      return async () => { if (!op.current() || !catalog.entries().some(cur => cur.key === entry.key)) return; await op.request(`/api/hosts/${encodeURIComponent(entry.project.hostId)}/projects/${encodeURIComponent(entry.project.id)}`, 'DELETE'); if (op.current()) await catalog.refresh(); };
    },
  };
}

export type RemoteList = ReturnType<typeof createLegacyRemoteProjectsList> & {
  mutateSwarm?: (payload: Record<string, unknown>) => Promise<boolean>;
  swarmOnly?: () => boolean;
  swarmOffline?: () => boolean;
  swarmSyncing?: () => boolean;
  swarmPhase?: () => MobileSwarmCatalogPhase;
};

/**
 * Exclusive catalog dispatcher:
 * - When Swarm mode is selected (online OR same-account authorized offline), routes 100% of reads
 *   and actions exclusively to the authenticated Swarm catalog controller, keeping the legacy
 *   `/api/hosts` lane completely inactive (zero legacy requests, zero mixing, zero fallback).
 * - When Swarm is NOT selected, preserves the standalone non-Swarm local / SSH remote list as-is.
 */
export function createRemoteProjectsList(active: () => boolean, archived = () => false, options?: { requireLifecycleActive?: boolean }): RemoteList {
  const swarmSelected = () => isMobileSwarmSelected(typeof swarmStatus === 'function' ? swarmStatus() : null);
  const legacy = createLegacyRemoteProjectsList(() => active() && !swarmSelected(), archived, options);
  const swarm = createMobileSwarmCatalogController({ active: () => active() && swarmSelected(), archived });

  const entries = computed(() => (swarmSelected() ? swarm.entries() : legacy.entries()));
  const orderedEntries = computed(() => (swarmSelected() ? swarm.orderedEntries() : legacy.orderedEntries()));
  const taskRows = computed(() => (swarmSelected() ? swarm.taskRows() : legacy.taskRows()));
  const layout = computed(() => (swarmSelected() ? null : legacy.layout()));

  return {
    entries,
    orderedEntries,
    orderProjects: ps => (swarmSelected() ? ps : legacy.orderProjects(ps)),
    layout,
    layoutError: legacy.layoutError,
    taskRows,
    state: key => (swarmSelected() ? swarm.state(key) : legacy.state(key)),
    capture: target => (swarmSelected() || isSwarmRemoteTarget(target) ? swarm.list.capture(target) : legacy.capture(target)),
    current: () => (swarmSelected() ? swarm.current() : legacy.current()),
    promote: activity => (swarmSelected() ? Promise.resolve() : legacy.promote(activity)),
    serverManagedOrder: () => (swarmSelected() ? false : legacy.serverManagedOrder()),
    collapsed: projectId => (swarmSelected() ? swarm.collapsed(projectId) : legacy.collapsed(projectId)),
    canOrder: () => (swarmSelected() ? false : legacy.canOrder()),
    saveOrder: order => (swarmSelected() ? false : legacy.saveOrder(order)),
    setCollapsed: (projectId, next) => (swarmSelected() ? swarm.setCollapsed(projectId, next) : legacy.setCollapsed(projectId, next)),
    refresh: force => (swarmSelected() ? swarm.refresh(force) : legacy.refresh(force)),
    more: (key, directory) => (swarmSelected() ? Promise.resolve() : legacy.more(key, directory)),
    worktree: (key, directory) => (swarmSelected() ? undefined : legacy.worktree(key, directory)),
    checkout: (key, directory) => (swarmSelected() ? undefined : legacy.checkout(key, directory)),
    draft: (key, directory) => (swarmSelected() ? swarm.draft(key, directory) : legacy.draft(key, directory)),
    search: (term, signal) => (swarmSelected() ? Promise.resolve([]) : legacy.search(term, signal)),
    searchProjects: term => (swarmSelected() ? [] : legacy.searchProjects(term)),
    searchCurrent: row => (swarmSelected() ? Boolean(swarm.draft(row.key)) : legacy.searchCurrent(row)),
    ready: () => (swarmSelected() ? swarm.ready() : legacy.ready()),
    open: (key, row) => (swarmSelected() ? swarm.open(key, row) : legacy.open(key, row)),
    reconnect: entry => (swarmSelected() || isSwarmRemoteTarget(entry.target) ? swarm.refresh(true) : legacy.reconnect(entry)),
    captureProjectClose: entry => (swarmSelected() || isSwarmRemoteTarget(entry.target) ? async () => {} : legacy.captureProjectClose(entry)),
    mutateSwarm: swarm.mutateSwarm,
    swarmOnly: swarmSelected,
    swarmOffline: swarm.offline,
    swarmSyncing: swarm.syncing,
    swarmPhase: swarm.catalogPhase,
  };
}
type Folders = NonNullable<RemoteHostSummaries['folders']>;
type Folder = Folders['foldersMap'][string][number];
export type RemoteProjectNavigation = { onOpenRemoteSession: (target: RemoteProjectSessionTarget, draft?: RemoteProjectDraftTarget) => void; onNewRemoteSession?: (draft: RemoteProjectDraftTarget) => void; onRemoteFiles?: (draft: RemoteProjectDraftTarget) => void; onRemoteChanges?: (draft: RemoteProjectDraftTarget) => void };
type WorktreeRemoval = { tree: NonNullable<ReturnType<RemoteList['worktree']>>; target: RemoteRuntimeTarget };

export function RemoteProjectCard(props: {
  entry: RemoteProjectEntry; list: RemoteList; taskRow?: Parameters<RemoteList['open']>[1]; compact?: boolean; sidebar?: boolean; first?: boolean; divider?: boolean;
  selected?: (target: RemoteProjectSessionTarget) => boolean; activeSession?: { id: string; directory: string; remote: RemoteRuntimeTarget };
  revealed?: string | null; onReveal?: (id: string | null) => void; projectMove?: { up: boolean; down: boolean; move: (delta: -1 | 1) => void };
  scroll?: { drag: ProjectsOrderScroll; register: (stop: () => void) => () => void };
  taskDrag?: Pick<Parameters<typeof ProjectsTaskCard>[0], 'dragHandlers' | 'dragActive' | 'dragClaimed' | 'consumeDragClick' | 'cancelDrag'>;
} & RemoteProjectNavigation) {
  const defaultVisible = 3;
  const [ui, setUi] = createStore({
    visibleLimit: defaultVisible, pending: false, notice: null as ToastMessage | null, nextTitle: '', selection: null as ReadonlySet<string> | null,
    editor: null as { label: string; save: (v: string) => void; smartTitle?: () => void } | null, worktree: null as RemoteProjectDraftTarget | null,
    removingWorktree: null as WorktreeRemoval | null, editingProject: null as { draft: RemoteProjectDraftTarget; section: 'identity' | 'paths' } | null,
    overlay: null as ProjectsSessionDragProjection | null, draggedKey: undefined as string | undefined, shifts: undefined as ReadonlyMap<string, number> | undefined,
  });
  let lastPagedDir: string | undefined, suppressToggle = false, dragTarget: RemoteRuntimeTarget | undefined;
  const toggleSeq = signal(0), editorMounted = signal(false), editorUnmountTimer = createTimeout();
  effect(() => {
    if (ui.editor() && props.list.current()) { editorUnmountTimer.clear(); editorMounted.set(true); }
    else if (untracked(editorMounted)) editorUnmountTimer.schedule(() => { if (!untracked(ui.editor)) editorMounted.set(false); }, 350);
  });
  const project = () => props.entry.project, expanded = () => props.list.collapsed(project().id) !== true;
  const mark = () => { const iconImage = project().iconImage, remote = props.entry.target; return iconImage && remote ? { id: project().remoteProjectId, iconImage, remote } : undefined; };
  const iconBg = () => /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(project().iconBackground ?? '') ? project().iconBackground! : undefined;
  const state = computed(() => props.list.state(props.entry.key)), pinned = computed(() => new Set(state().summary?.pinnedSessionIds));
  const indexed = computed(() => new Map(state().summary?.directories.flatMap(d => d.sessions).map(s => [s.id, s])));
  const unread = (sid: string) => state().summary?.unread?.sessions[sid], folders = (dir: string) => state().summary?.folders?.foldersMap[dir] ?? [];
  const running = (sid: string) => state().online && !state().summary?.stale && ['busy', 'retry'].includes(text(record(record(record(indexed().get(sid)?.metadata).yuri).sessionStatus).type));
  const scopeKey = () => remoteOrderScopeKey(project());
  const rows = computed(() => {
    if (props.taskRow) return [props.taskRow];
    const pins = pinned();
    return orderScopedSessions(state().rows, scopeKey(), state().summary?.order, row => row.activity, pins.size > 0 ? { pinnedIds: pins } : undefined);
  });
  type SessionRow = ReturnType<typeof rows>[number];
  const sessionKey = (r: Parameters<RemoteList['open']>[1]) => JSON.stringify([r.directory, r.id]);
  const wideSelected = (r: { id: string; directory: string }) => { const remote = props.entry.target; return !!remote && rowSelected(sessionSelectionKey({ kind: 'session', id: r.id, directory: r.directory, title: '', remote })); };
  const isCurrentSession = (r: SessionRow) => { const a = props.activeSession; return (!!a && a.id === r.id && a.directory === r.directory && sameTarget(props.entry.target, a.remote)) || wideSelected(r); };

  const byDirectory = computed(() => {
    const groups = new Map<string, SessionRow[]>(), order = state().summary?.order, pins = pinned();
    for (const r of rows()) (groups.get(r.directory) ?? groups.set(r.directory, []).get(r.directory)!).push(r);
    // Retain older directory-scoped mobile ranks until a project-wide order exists.
    if (!order?.sessionOrderByScope[scopeKey()]) for (const [dir, g] of groups) {
      if (order?.sessionOrderByScope[dir]) groups.set(dir, orderScopedSessions(g, dir, order, row => row.activity, pins.size > 0 ? { pinnedIds: pins } : undefined));
    }
    return groups;
  });
  const visible = computed(() => {
    const pos = new Map<string, number>(), groups = byDirectory();
    return rows().map(r => { const i = pos.get(r.directory) ?? 0; pos.set(r.directory, i + 1); return groups.get(r.directory)![i]!; }).filter((r, i) => i < ui.visibleLimit() || running(r.id) || isCurrentSession(r));
  });
  const showFewer = () => ui.visibleLimit() > defaultVisible && rows().length > defaultVisible, showMore = () => visible().length < rows().length || state().hasMore;

  const treeRows = computed(() => {
    const nodes: Array<{ key: string; depth: number; directory: string } & ({ folder: Folder; row?: never } | { row: SessionRow; folderID?: string; folder?: never })> = [];
    const seen = new Set<string>(), collapsed = new Set(state().summary?.folders?.collapsedFolderIds);
    const memberships = new Map<string, Map<string, string>>(), byFolder = new Map<string, SessionRow[]>(), unfiled: SessionRow[] = [];
    const sNode = (row: SessionRow, depth: number, folderID?: string) => ({ key: JSON.stringify(['session', row.directory, row.id]), depth, directory: row.directory, row, folderID });
    for (const dir of new Set([...state().paths, ...byDirectory().keys()])) {
      const members = folders(dir); if (!members.length) continue;
      const m = new Map<string, string>(); for (const f of members) for (const sid of f.sessionIds) if (!m.has(sid)) m.set(sid, f.id);
      memberships.set(dir, m);
    }
    for (const r of visible()) { const fid = memberships.get(r.directory)?.get(r.id); if (!fid) unfiled.push(r); else { const k = JSON.stringify([r.directory, fid]); (byFolder.get(k) ?? byFolder.set(k, []).get(k)!).push(r); } }
    for (const dir of memberships.keys()) {
      const members = folders(dir), ids = new Set(members.map(f => f.id)), children = new Map<string, Folder[]>(), roots: Folder[] = [];
      for (const f of members) (!f.parentId || !ids.has(f.parentId) ? roots : (children.get(f.parentId) ?? children.set(f.parentId, []).get(f.parentId)!)).push(f);
      const append = (folder: Folder, depth: number) => {
        const k = JSON.stringify([dir, folder.id]); if (seen.has(k)) return;
        seen.add(k); nodes.push({ key: JSON.stringify(['folder', dir, folder.id]), depth, directory: dir, folder });
        if (collapsed.has(folder.id)) return;
        for (const c of children.get(folder.id) ?? []) append(c, depth + 1);
        for (const r of byFolder.get(k) ?? []) nodes.push(sNode(r, depth + 1, folder.id));
      };
      roots.forEach(f => append(f, 0));
    }
    for (const r of unfiled) nodes.push(sNode(r, 0));
    return nodes;
  });

  const geometry: ProjectsSessionGeometry = new Map();
  const treeMotion = createSessionListMotion({
    items: treeRows,
    keyOf: n => n.key,
    resetKey: () => `${props.entry.key}\0${ui.visibleLimit()}\0${epoch()}`,
    disabled: () => !expanded() || !!ui.draggedKey(),
    rowStep: () => dimensions().rowHeight,
    exitMode: 'layout',
    canExitItem: n => !!n.row,
  });
  const draggedTitle = computed(() => treeRows().find(n => n.key === ui.draggedKey())?.row?.title || t('mobile.sessions.untitled'));
  const dragRows = computed(() => treeRows().filter(n => !!n.row)), dragIDs = computed(() => dragRows().map(n => n.key)), dragPos = computed(() => new Map(dragIDs().map((k, i) => [k, i])));
  const dragRuns = computed(() => { let run = 0, prev: ReturnType<typeof treeRows>[number] | undefined; const runs = new Map<string, number>(); for (const n of treeRows()) { if (!prev?.row || !n.row || n.directory !== prev.directory || n.folderID !== prev.folderID) run++; if (n.row) runs.set(n.key, run); prev = n; } return runs; });
  const dragCurrent = () => !isSwarmRemoteTarget(props.entry.target) && props.list.current() && state().online && expanded() && !ui.pending() && !ui.selection();
  const drag = props.scroll && createProjectsSessionDrag({
    holdMovePx: 4,
    ids: dragIDs, geometry, scroll: props.scroll.drag, generation: epoch, current: () => dragCurrent() && !!dragTarget && sameTarget(props.entry.target, dragTarget),
    batch,
    onLift: () => Haptics.impact('light'),
    changed: v => { const runs = v && dragRuns(); setUi({ overlay: v, draggedKey: v?.id, shifts: v && runs && runs.get(v.id) === runs.get(v.over) ? v.shifts : undefined }); },
    commit: (a, o) => { treeMotion.suppressNext(); void reorder(a, o); },
  });
  const unregisterDrag = drag && props.scroll?.register(drag.cancel);
  if (drag) effect(() => {
    const ok = dragCurrent(), target = props.entry.target, ids = ok ? dragIDs() : []; epoch();
    untracked(() => { if (!ok || (dragTarget && !sameTarget(target, dragTarget))) return drag.cancel(); const keep = new Set(ids); for (const k of geometry.keys()) if (!keep.has(k)) geometry.delete(k); drag.reconcile(ids); });
  });
  cleanup(() => { unregisterDrag?.(); drag?.dispose(); geometry.clear(); });

  const isSwarmProject = () => isSwarmRemoteTarget(props.entry.target);
  const isSwarmOffline = () => isSwarmProject() && (!state().online || props.entry.host?.state === 'offline' || props.list.swarmOffline?.() === true);
  const label = () => project().label || nameOf(project().path.replace(/\\/g, '/')), hostLabel = () => props.entry.host?.name ?? project().hostId;
  const status = () => {
    if (isSwarmProject()) {
      return isSwarmOffline() ? t('remoteProjects.state.offline') : '';
    }
    const rs = project().remoteState, h = props.entry.host;
    return rs === 'remote-removed' ? t('remoteProjects.remote-removed') : rs === 'host-unavailable' || !h || h.available === false || (h.state === 'connected' && !props.entry.target) ? t('remoteProjects.host-unavailable') : h.state === 'connected' && !state().online ? t('remoteProjects.unknown') : t(`remoteProjects.state.${h.state}`);
  };
  const footer = () => { const s = state(), n = s.rows.length; return [hostLabel(), status(), !s.complete && !n ? '' : (n === 1 ? t('mobile.sessions.project.sessionsSingle') : t('mobile.sessions.project.sessionsPlural', { count: n })) + (s.complete || isSwarmOffline() ? '' : '+')].filter(Boolean).join(' · '); };

  async function write(target: RemoteRuntimeTarget, work: (op: ReturnType<RemoteList['capture']>) => Promise<unknown>) {
    if (ui.pending() || !props.list.current()) return;
    const op = props.list.capture(target); setUi({ pending: true, notice: null });
    try { await work(op); if (op.current()) { setUi('editor', null); await props.list.refresh(); } }
    catch { if (op.current()) setUi('notice', { kind: 'error', title: t('common.unavailable') }); } finally { setUi('pending', false); }
  }
  const mutate = (t: RemoteRuntimeTarget, p: string, m: string, b?: unknown) => write(t, op => op.request(p, m, b));
  const edit = (label: string, value: string, save: (v: string) => void, smartTitle?: () => void) => setUi({ nextTitle: value, editor: { label, save, smartTitle } });
  const changeFolders = (target: RemoteRuntimeTarget, change: (p: Folders) => void, committed?: () => void) => write(target, async ({ request: req }) => {
    const p = await req('/api/session-folders') as Folders; if (!p?.foldersMap || !Array.isArray(p.collapsedFolderIds)) throw new Error('Invalid remote session folders');
    change(p); await req('/api/session-folders', 'POST', { ...p, updatedAt: Date.now() }); committed?.();
  });
  const moveSessionsToFolder = (target: RemoteRuntimeTarget, dir: string, ids: Set<string>, destId: string, committed?: () => void) => changeFolders(target, p => {
    const list = p.foldersMap[dir] ?? []; if (destId !== 'root' && !list.some(f => f.id === destId)) throw new Error('Remote folder missing');
    for (const f of list) f.sessionIds = [...f.sessionIds.filter(sid => !ids.has(sid)), ...(f.id === destId ? ids : [])];
  }, committed);
  async function reorder(active: string, over: string) {
    const src = dragRows()[dragPos().get(active) ?? -1], dst = dragRows()[dragPos().get(over) ?? -1];
    if (!src?.row || !dst?.row || src.row.directory !== dst.row.directory || src.folderID !== dst.folderID) return;
    const target = props.list.open(props.entry.key, src.row); if (!target || !dragTarget || !sameTarget(target, dragTarget)) return;
    const dir = src.row.directory, sessions = rows(), scope = scopeKey();
    const mutation = buildSessionReorderMutation({
      snapshot: state().summary?.order, scopeKey: scope, activeId: src.row.id, overId: dst.row.id,
      visibleIds: dragRows().filter(n => n.directory === dir && n.folderID === src.folderID).map(n => n.row!.id),
      allScopeIds: sessions.map(r => r.id), activityById: Object.fromEntries(sessions.map(r => [r.id, r.activity])),
    });
    if (!mutation) return;
    await write(target, async ({ request: req }) => {
      const p = await req('/api/session-folders') as Folders; if (!p?.foldersMap || !Array.isArray(p.collapsedFolderIds)) throw new Error('Invalid remote session folders');
      const members = p.foldersMap[dir] ?? [], fOf = (sid: string) => members.find(f => f.sessionIds.includes(sid))?.id;
      if (fOf(src.row!.id) !== src.folderID || fOf(dst.row!.id) !== src.folderID) { await props.list.refresh(); throw new Error('Remote session folder changed'); }
      await req('/api/session-folders/order', 'POST', { scopeKey: scope, order: mutation.order, activity: mutation.activity });
      void props.list.promote(new Map([[target.projectId, Date.now()]]));
    });
  }
  const editFolder = (draft: RemoteProjectDraftTarget, folder?: Folder, parentId: string | null = null) =>
    edit(t(folder ? 'sessions.sidebar.session.menu.rename' : 'remoteProjects.newFolder'), folder?.name ?? '', name => {
      void changeFolders(draft.remote, p => {
        const list = p.foldersMap[draft.directory] ?? [];
        if (folder) { const cur = list.find(i => i.id === folder.id); if (!cur) throw new Error('Remote folder missing'); cur.name = name; }
        else { if (parentId && !list.some(i => i.id === parentId)) throw new Error('Remote parent folder missing'); p.foldersMap[draft.directory] = [...list, { id: id(), name, parentId, createdAt: Date.now(), sessionIds: [] }]; }
      });
    });
  const runGuarded = async (work: () => Promise<void>, errorKey: Parameters<typeof t>[0] = 'common.unavailable') => { setUi({ pending: true, notice: null }); try { await work(); } catch { if (props.list.current()) setUi('notice', { kind: 'error', title: t(errorKey) }); } finally { setUi('pending', false); } };

  const buildProjectMenuItemsList = (): NativeActionMenuItem[] => {
    const draft = props.list.draft(props.entry.key);
    if (isSwarmRemoteTarget(props.entry.target)) {
      return [
        ...(draft && props.onNewRemoteSession ? [{ id: 'new-session', label: t('sessions.sidebar.project.actions.newSession'), icon: 'chat-new' as const }] : []),
        { id: 'sync', label: t('sessions.sidebar.project.actions.syncSessions'), icon: 'refresh' as const },
      ];
    }
    const trees = draft ? state().paths.filter(dir => props.list.worktree(props.entry.key, dir)) : [];
    return [
      ...(draft && props.onNewRemoteSession ? [{ id: 'new-session', label: t('sessions.sidebar.project.actions.newSession'), icon: 'chat-new' as const }, { id: 'worktree', label: t('sessions.sidebar.project.actions.newWorktree'), icon: 'git-branch' as const }] : []),
      ...(trees.length ? [{ id: 'worktrees', label: t('mobile.projectEdit.worktreesTitle'), icon: 'node-tree' as const }] : []), ...(draft ? [{ id: 'folder', label: t('remoteProjects.newFolder'), icon: 'folder-add' as const }] : []),
      { id: 'sync', label: t('sessions.sidebar.project.actions.syncSessions'), icon: 'refresh' as const }, ...(draft ? [{ id: 'edit', label: t('sessions.sidebar.project.actions.edit'), icon: 'edit' as const }] : []),
      ...(draft && props.onRemoteFiles ? [{ id: 'files', label: t('mobile.menu.files'), icon: 'folder' as const }] : []), ...(draft && props.onRemoteChanges ? [{ id: 'changes', label: t('mobile.menu.changes'), icon: 'git-branch' as const }] : []),
      ...(draft && project().paths ? [{ id: 'paths', label: t('workspace.paths.sectionTitle'), icon: 'folder-open' as const }] : []),
      ...(props.projectMove?.up ? [{ id: 'move-up', label: t('mobile.sessions.moveUpAria', { label: label() }), icon: 'arrow-up' as const }] : []),
      ...(props.projectMove?.down ? [{ id: 'move-down', label: t('mobile.sessions.moveDownAria', { label: label() }), icon: 'arrow-down' as const }] : []),
      ...(draft && rows().length ? [{ id: 'select', label: t('sessions.sidebar.header.actions.selectSessions'), icon: 'checkbox-circle' as const }] : []),
      { id: 'close', label: t('sessions.sidebar.project.actions.closeProject'), icon: 'close' as const, role: 'destructive' as const },
    ];
  };
  async function runProjectMenuAction(action: string | null) {
    if (!action || ui.pending() || !props.list.current()) return;
    const entry = props.entry, draft = props.list.draft(entry.key), closeProject = props.list.captureProjectClose(entry), trees = draft ? state().paths.filter(dir => props.list.worktree(entry.key, dir)) : [];
    if (action === 'sync') return runGuarded(() => props.list.reconnect(props.entry), 'remoteProjects.host-unavailable');
    if (action === 'move-up' || action === 'move-down') return props.projectMove?.move(action === 'move-up' ? -1 : 1);
    if (action === 'close') { const ok = await confirmAction(t('sessions.sidebar.project.actions.closeProject'), t('mobile.projects.closeConfirmMessage', { title: label() }), 'close', t('mobile.sessions.confirmRemoveProject')); if (ok.action === 'close' && entry.key === props.entry.key && props.list.current() && !ui.pending()) await runGuarded(closeProject); return; }
    const cur = props.list.draft(props.entry.key); if (!draft || !cur || !sameTarget(cur.remote, draft.remote)) return;
    if (action === 'new-session') void newSessionInWorkspace(cur); else if (action === 'files') props.onRemoteFiles?.(cur); else if (action === 'changes') props.onRemoteChanges?.(cur);
    else if (action === 'worktree') setUi('worktree', cur); else if (action === 'worktrees') void chooseWorktree(trees, cur.remote); else if (action === 'folder') editFolder(cur);
    else if (action === 'edit' || action === 'paths') setUi('editingProject', { draft: cur, section: action === 'edit' ? 'identity' : 'paths' }); else if (action === 'select') setUi('selection', new Set());
  }
  async function openProjectMenu() {
    if (ui.pending() || !props.list.current()) return;
    Haptics.impact('light');
    const entry = props.entry;
    const titleLeading = () => (
      <View
        testID="projects-menu-project-avatar"
        class="shrink-0 items-center justify-center rounded-full overflow-hidden"
        style={{
          width: 24,
          height: 24,
          backgroundColor: iconBg() ?? `color-mix(in srgb, ${token('muted')} 65%, transparent)`,
          borderWidth: 0.5,
          borderColor: `color-mix(in srgb, ${token('foreground')} 8%, transparent)`,
        }}
      >
        <NativeProjectIcon
          project={mark()}
          active={state().online && props.list.current()}
          size={16}
          fallback={<Icon name={configuredProjectIcon(project().icon ?? undefined) ?? ((project().paths?.length ?? 0) > 1 ? 'folders' : 'code-box')} size={14} color={taskProjectIconColor(project().color ?? undefined)} />}
        />
      </View>
    );
    const { action } = await showNativeActionSheet({ title: label(), titleLeading, items: buildProjectMenuItemsList() });
    if (!props.list.current() || entry.key !== props.entry.key || ui.pending()) return;
    await runProjectMenuAction(action);
  }
  const selectedRows = computed(() => { const s = ui.selection(); return s?.size ? rows().filter(r => s.has(sessionKey(r))) : []; });
  const toggleSelected = (r: Parameters<RemoteList['open']>[1]) => { const k = sessionKey(r), next = new Set(ui.selection()); if (next.has(k)) next.delete(k); else next.add(k); setUi('selection', next); };
  function runTaskAction(row: SessionRow, action: TaskRailAction['id'], target = props.list.open(props.entry.key, row)) {
    if (!target || ui.pending()) return;
    if (isSwarmRemoteTarget(target)) {
      const att = unread(row.id);
      void runGuarded(async () => {
        if (action === 'pin') {
          const ok = await props.list.mutateSwarm?.({ action: 'setPinned', sid: target.sessionId, pinned: !pinned().has(row.id), pinnedAt: Date.now() });
          if (!ok) throw new Error('Swarm catalog mutate failed');
        } else if (action === 'read') {
          if (att?.unreadCount) {
            const ok1 = await props.list.mutateSwarm?.({ action: 'setManualUnread', sid: target.sessionId, unread: false });
            const ok2 = await props.list.mutateSwarm?.({ action: 'setReadWatermark', sid: target.sessionId, watermark: Date.now() });
            if (!ok1 && !ok2) throw new Error('Swarm catalog mutate failed');
          } else {
            const ok = await props.list.mutateSwarm?.({ action: 'setManualUnread', sid: target.sessionId, unread: true });
            if (!ok) throw new Error('Swarm catalog mutate failed');
          }
        } else {
          const ok = await props.list.mutateSwarm?.({ action: 'setTaskArchive', sid: target.sessionId, archivedAt: row.archived ? 0 : Date.now() });
          if (!ok) throw new Error('Swarm catalog mutate failed');
        }
      });
      return;
    }
    const sid = encodeURIComponent(target.sessionId), att = unread(row.id);
    if (action === 'pin') void mutate(target, `/api/yuri/session-index/session/${sid}/pin`, pinned().has(row.id) ? 'DELETE' : 'POST');
    else if (action === 'read') void mutate(target, `/api/yuri/session-unread/${sid}`, 'PUT', { unread: !att?.unreadCount, expectedRevision: att?.revision ?? 0 });
    else void mutate(target, `/api/yuri/sessions/${sid}/archive`, 'PUT', { archivedAt: row.archived ? 0 : Date.now(), directory: target.directory });
  }
  async function bulkAction(action: 'archive' | 'delete' | 'folder') {
    const draft = props.list.draft(props.entry.key), selected = selectedRows(); if (!draft || ui.pending() || !selected.length) return;
    const isCur = () => sameTarget(props.list.draft(props.entry.key)?.remote, draft.remote);
    if (action === 'delete' && ((await confirmAction(t('sessions.sidebar.dialogs.deleteSessions.title'), t(selected.length === 1 ? 'sessions.sidebar.dialogs.deleteSessions.singleDescription' : 'sessions.sidebar.dialogs.deleteSessions.pluralDescription', { count: selected.length }), 'delete', t('sessions.sidebar.dialogs.deleteSessions.titleAction'))).action !== 'delete' || !isCur())) return;
    if (action === 'folder') {
      const dirs = unique(selected.map(r => r.directory)), dests = dirs.flatMap(dir => folders(dir).map(f => ({ dir, folder: f, key: JSON.stringify([dir, f.id]) })));
      const choice = await showSheet(t('sessions.sidebar.bulkActions.moveToFolder'), dests.map(d => ({ id: d.key, label: dirs.length > 1 ? `${d.folder.name} · ${d.dir}` : d.folder.name })));
      const dest = dests.find(d => d.key === choice.action); if (!dest || !isCur()) return;
      const members = selected.filter(r => r.directory === dest.dir);
      return moveSessionsToFolder(draft.remote, dest.dir, new Set(members.map(r => r.id)), dest.folder.id, () => { const moved = new Set(members.map(sessionKey)), rem = new Set([...(ui.selection() ?? [])].filter(k => !moved.has(k))); setUi('selection', rem.size ? rem : null); });
    }
    await write(draft.remote, async ({ request: req }) => {
      const rem = new Set(ui.selection()), ts = Date.now();
      for (const r of selected) {
        if (!isCur()) break;
        const target = props.list.open(props.entry.key, r); if (!target || !sameTarget(target, draft.remote)) continue;
        try { if (action === 'delete') await req(`/api/session/${encodeURIComponent(r.id)}?${query(r.directory)}`, 'DELETE'); else await req(`/api/yuri/sessions/${encodeURIComponent(r.id)}/archive`, 'PUT', { archivedAt: ts, directory: r.directory }); rem.delete(sessionKey(r)); } catch {}
      }
      if (!isCur()) return;
      setUi('selection', rem.size ? rem : null);
      if (selected.some(r => rem.has(sessionKey(r)))) { await props.list.refresh(); throw new Error('Remote bulk action failed'); }
    });
  }
  const buildSessionMenuItemsList = (row: SessionRow, resolve = () => props.list.open(props.entry.key, row)): NativeActionMenuItem[] => {
    const target = resolve();
    if (isSwarmRemoteTarget(target ?? props.entry.target)) {
      return [
        ...(!row.archived ? [{ id: 'pin', label: t(pinned().has(row.id) ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin'), icon: pinned().has(row.id) ? ('unpin' as const) : ('pushpin' as const) }, { id: 'unread', label: t(unread(row.id)?.unreadCount ? 'sessions.sidebar.session.menu.markRead' : 'sessions.sidebar.session.menu.markUnread'), icon: unread(row.id)?.unreadCount ? ('mail-open' as const) : ('mail' as const) }] : []),
        { id: 'archive', label: t(row.archived ? 'sessions.sidebar.session.menu.unsettle' : 'sessions.sidebar.bulkActions.archive'), icon: row.archived ? ('undo-2' as const) : ('archive' as const), ...(row.archived ? {} : { separated: true }) },
      ];
    }
    const candidates = folders(target?.directory ?? row.directory);
    return [
      { id: 'rename', label: t('sessions.sidebar.session.menu.rename'), icon: 'edit' as const },
      ...(!row.archived ? [{ id: 'pin', label: t(pinned().has(row.id) ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin'), icon: pinned().has(row.id) ? ('unpin' as const) : ('pushpin' as const) }, { id: 'unread', label: t(unread(row.id)?.unreadCount ? 'sessions.sidebar.session.menu.markRead' : 'sessions.sidebar.session.menu.markUnread'), icon: unread(row.id)?.unreadCount ? ('mail-open' as const) : ('mail' as const) }, ...(candidates.length ? [{ id: 'folder', label: t('sessions.sidebar.folders.moveToFolder'), icon: 'folder' as const }] : [])] : []),
      { id: 'archive', label: t(row.archived ? 'sessions.sidebar.session.menu.unsettle' : 'sessions.sidebar.bulkActions.archive'), icon: row.archived ? ('undo-2' as const) : ('archive' as const), ...(row.archived ? {} : { separated: true }) },
      { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), icon: 'delete-bin' as const, role: 'destructive' as const },
    ];
  };
  async function runSessionMenuAction(row: SessionRow, action: string | null, resolve = () => props.list.open(props.entry.key, row)) {
    const target = resolve(); if (!action || !target || ui.pending()) return;
    const isCur = () => { const v = resolve(); return v?.sessionId === target.sessionId && v.directory === target.directory && sameTarget(v, target); };
    const path = `/api/session/${encodeURIComponent(target.sessionId)}?${query(target.directory)}`, candidates = folders(target.directory);
    if (action === 'rename') edit(t('sessions.sidebar.session.menu.rename'), target.title,
      title => { if (isCur()) void mutate(target, path, 'PATCH', { title }); },
      () => {
        if (!isCur()) return;
        void write(target, async op => {
          const session = { id: target.sessionId, directory: target.directory, title: target.title };
          const requestedAt = await requestSmartSessionTitle(op.request, session);
          followRemoteSmartSessionTitle(op, session, requestedAt, props.list.refresh);
        });
      },
    );
    else if (action === 'folder') { const c = await showSheet(t('sessions.sidebar.folders.moveToFolder'), [...candidates.map(f => ({ id: f.id, label: f.name })), { id: 'root', label: t('sessions.sidebar.folders.removeFromFolder') }]); if (c.action && c.action !== 'cancel' && isCur()) void moveSessionsToFolder(target, target.directory, new Set([target.sessionId]), c.action); }
    else if (action === 'pin' || action === 'unread' || action === 'archive') runTaskAction(row, action === 'unread' ? 'read' : action === 'archive' ? (row.archived ? 'restore' : 'settle') : 'pin', target);
    else if (action === 'delete') { const ok = await confirmAction(t('sessions.sidebar.dialogs.deleteSession.title'), t('sessions.sidebar.dialogs.deleteSession.single', { sessionTitle: target.title }), 'delete', t('sessions.sidebar.dialogs.deleteSession.titleAction')); if (ok.action === 'delete' && isCur()) void mutate(target, path, 'DELETE'); }
  }
  async function openSessionMenu(row: SessionRow, resolve = () => props.list.open(props.entry.key, row)) {
    const target = resolve(); if (!target || ui.pending()) return;
    Haptics.impact('light');
    const isCur = () => { const v = resolve(); return v?.sessionId === target.sessionId && v.directory === target.directory && sameTarget(v, target); };
    const { action } = await showNativeActionSheet({ title: target.title, items: buildSessionMenuItemsList(row, resolve) });
    if (!isCur() || ui.pending()) return;
    await runSessionMenuAction(row, action, resolve);
  }
  const folderMenuItems: NativeActionMenuItem[] = [{ id: 'rename', label: t('sessions.sidebar.session.menu.rename'), icon: 'edit' }, { id: 'add', label: t('sessions.sidebar.folderItem.newSubfolder'), icon: 'folder-add' }, { id: 'delete', label: t('sessions.sidebar.dialogs.deleteSession.titleAction'), icon: 'delete-bin', role: 'destructive' }];
  function runFolderMenuAction(dir: string, folder: Folder, action: string | null) {
    const draft = props.list.draft(props.entry.key, dir); if (!action || !draft || ui.pending()) return;
    if (action === 'rename') editFolder(draft, folder); else if (action === 'add') editFolder(draft, undefined, folder.id);
    else if (action === 'delete') void changeFolders(draft.remote, p => { const list = p.foldersMap[dir] ?? [], rem = new Set([folder.id]); for (let prev = 0; prev !== rem.size;) { prev = rem.size; for (const i of list) if (i.parentId && rem.has(i.parentId)) rem.add(i.id); } p.foldersMap[dir] = list.filter(i => !rem.has(i.id)); p.collapsedFolderIds = p.collapsedFolderIds.filter(fid => !rem.has(fid)); });
  }
  async function openFolderMenu(dir: string, folder: Folder) {
    const draft = props.list.draft(props.entry.key, dir); if (!draft || ui.pending()) return;
    Haptics.impact('light');
    const { action } = await showNativeActionSheet({ title: folder.name, items: folderMenuItems });
    if (!sameTarget(props.list.draft(props.entry.key)?.remote, draft.remote) || ui.pending()) return;
    runFolderMenuAction(dir, folder, action);
  }
  function openTarget(target: RemoteProjectSessionTarget) {
    const draft = props.list.draft(props.entry.key, target.directory); if (!draft || !sameTarget(draft.remote, target)) return;
    Haptics.impact('light');
    const att = unread(target.sessionId);
    if (att?.unreadCount) {
      if (isSwarmRemoteTarget(target)) {
        void props.list.mutateSwarm?.({ action: 'setManualUnread', sid: target.sessionId, unread: false }).catch(() => {});
        void props.list.mutateSwarm?.({ action: 'setReadWatermark', sid: target.sessionId, watermark: Date.now() }).catch(() => {});
      }
      else void props.list.capture(target).request(`/api/yuri/session-unread/${encodeURIComponent(target.sessionId)}`, 'PUT', { unread: false, expectedRevision: att.revision }).catch(() => {});
    }
    props.onOpenRemoteSession(target, draft);
  }
  const openSession = (r: Parameters<RemoteList['open']>[1]) => { const target = props.list.open(props.entry.key, r); if (target) openTarget(target); };
  const prefetchRemoteRow = (r: Parameters<RemoteList['open']>[1]) => {
    if (typeof prefetchSessionHistory !== 'function') return;
    const target = props.list.open(props.entry.key, r);
    if (!target || isSwarmRemoteTarget(target)) return;
    prefetchSessionHistory({
      kind: 'session',
      id: target.sessionId,
      title: target.title,
      directory: target.directory,
      remote: { hubId: target.hubId, hostId: target.hostId, instanceId: target.instanceId, ...(target.scopeGeneration ? { scopeGeneration: target.scopeGeneration } : {}) },
    });
  };
  function showNextPage() {
    if (!props.list.current() || !state().online || state().loading) return;
    const next = ui.visibleLimit() + 7; setUi('visibleLimit', next); if (rows().length >= next) return;
    const pageable = [...state().moreDirectories], start = pageable.indexOf(lastPagedDir ?? '') + 1, batch = [...pageable.slice(start), ...pageable.slice(0, start)].slice(0, 2);
    lastPagedDir = batch.at(-1); batch.forEach(dir => { void props.list.more(props.entry.key, dir); });
  }
  async function newSessionInWorkspace(draft: RemoteProjectDraftTarget) {
    const members = draft.project.paths ?? []; if (members.length < 2) return props.onNewRemoteSession?.(draft);
    const { action } = await showSheet(t('workspace.paths.sectionTitle'), members.map(dir => ({ id: dir, label: dir })));
    const dir = members.find(m => m === action), latest = dir ? props.list.draft(props.entry.key, dir) : undefined;
    if (latest && sameTarget(draft.remote, latest.remote) && latest.project.paths?.includes(latest.directory)) props.onNewRemoteSession?.(latest);
  }
  async function chooseWorktree(dirs: string[], target: RemoteRuntimeTarget) {
    const trees = dirs.flatMap(dir => { const w = props.list.worktree(props.entry.key, dir); return w ? [{ id: dir, label: formatWorktreeFooterLabel({ ...w, label: '' }) || dir }] : []; });
    if (!trees.length) return;
    const choice = await showSheet(t('mobile.projectEdit.worktreesTitle'), trees), picked = trees.find(w => w.id === choice.action);
    if (!picked || !sameTarget(props.entry.target, target)) return;
    const tree = props.list.worktree(props.entry.key, picked.id), draft = props.list.draft(props.entry.key, picked.id); if (!tree || !draft || ui.pending()) return;
    const op = props.list.capture(draft.remote);
    const { action } = await showSheet(tree.branch || nameOf(tree.path), [...(props.onNewRemoteSession ? [{ id: 'new', label: t('mobile.sessions.startNewChat') }] : []), { id: 'delete', label: t('mobile.projectEdit.deleteWorktreeConfirmButton'), role: 'destructive' }]);
    if (!op.current() || !sameTarget(props.entry.target, draft.remote)) return;
    if (action === 'new') props.onNewRemoteSession?.(draft); else if (action === 'delete') setUi('removingWorktree', { tree, target: draft.remote });
  }
  const toggle = () => { if (props.list.current() && !ui.selection()) batch(() => { Haptics.impact('light'); toggleSeq.set(toggleSeq() + 1); props.list.setCollapsed(project().id, expanded()); }); };
  const android = platform.os === 'android';
  const sidebarMode = () => props.sidebar === true;

  return <View testID={props.taskRow ? `projects-remote-task-${project().id}-${props.taskRow.id}` : `projects-remote-card-${project().id}`} style={props.taskRow || sidebarMode() ? undefined : android ? { ...androidFlatSurface(), borderRadius: projectHomeGeometry.radius } : projectHomeSurface(token('card'), dark())}>
    <If when={!!props.taskRow} else={<>
      <If when={sidebarMode()} else={
        <View class="flex-row items-center">
          <View accessible role="button" testID={`projects-remote-toggle-${project().id}`} class="min-w-0 flex-1 flex-row items-center" accessibilityLabel={`${label()}, ${footer()}`} accessibilityState={{ expanded: expanded() || !!ui.selection() }}
            onTouchStart={() => { suppressToggle = false; }} onLongPress={() => { suppressToggle = true; void openProjectMenu(); }} onPress={() => { if (suppressToggle) { suppressToggle = false; return; } toggle(); }}
            accessibilityActions={[{ name: 'activate' }]} onAccessibilityAction={e => { if (e.actionName === 'activate') toggle(); }} activeStyle={mobilePressActiveStyle('header')} style={{ minHeight: dimensions().headerHeight, padding: dimensions().headerInset, gap: dimensions().headerGap, borderRadius: projectHomeGeometry.radius, ...mobilePressTransition('header') }}>
            <View class="rounded-full shrink-0 items-center justify-center" style={{ ...(android ? androidFlatSurface(token('secondary')) : projectHomeControl(dark())), ...(iconBg() ? { backgroundColor: iconBg() } : {}), width: dimensions().icon, height: dimensions().icon }}><NativeProjectIcon project={mark()} active={state().online && props.list.current()} size={24} fallback={<Icon name={configuredProjectIcon(project().icon ?? undefined) ?? ((project().paths?.length ?? 0) > 1 ? 'folders' : 'code-box')} size={dimensions().glyph} color={taskProjectIconColor(project().color ?? undefined)} />} /></View>
            <View class="min-w-0 flex-1 gap-1"><Text class="font-semibold text-foreground" style={{ ...projectHomeGeometry.title, numberOfLines: 1 }}>{label()}</Text><View class="min-w-0 flex-row items-center gap-1"><Icon name="computer" size={12} color={muted()} /><Text testID={`projects-remote-meta-${project().id}`} class="min-w-0 shrink text-muted-foreground" style={{ ...projectHomeGeometry.meta, numberOfLines: 1 }}>{footer()}</Text></View></View>
            <View style={projectChevronStyle(expanded() || !!ui.selection(), toggleSeq() > 0)}><Icon name="arrow-down-s" size={projectHomeGeometry.chevron} color={muted()} /></View>
          </View>
          <If when={!!props.onNewRemoteSession}><Button testID={`projects-remote-new-${project().id}`} class="shrink-0 rounded-full items-center justify-center" style={{ width: dimensions().action, height: dimensions().action, marginRight: dimensions().headerInset, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} disabled={!state().online} accessibilityLabel={t('mobile.sessions.newSessionAria')} onPress={() => { const d = props.list.draft(props.entry.key); if (d) { Haptics.impact('light'); void newSessionInWorkspace(d); } }}><Icon name="add" size={16} color={muted()} /></Button></If>
          <If when={supportsAnchoredActionMenu()} else={<Button testID={`projects-remote-menu-${project().id}`} class="shrink-0 rounded-full items-center justify-center" style={{ width: dimensions().action, height: dimensions().action, marginRight: dimensions().headerInset, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} disabled={ui.pending()} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} onPress={() => { void openProjectMenu(); }}><Icon name="more-2" size={16} color={muted()} /></Button>}>
            <NativeActionMenuButton testID={`projects-remote-menu-${project().id}`} title={label()} class="shrink-0 rounded-full items-center justify-center" style={{ width: dimensions().action, height: dimensions().action, marginRight: dimensions().headerInset }} coverOffset={-dimensions().action} disabled={ui.pending()} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} items={buildProjectMenuItemsList()} onSelect={action => { void runProjectMenuAction(action); }}><Icon name="more-2" size={16} color={muted()} /></NativeActionMenuButton>
          </If>
        </View>
      }>
        <View class="flex-row items-center" style={{ height: 30, marginTop: 2, borderRadius: 8, paddingLeft: 4, paddingRight: 2, gap: 2 }}>
          <View accessible role="button" testID={`projects-remote-toggle-${project().id}`} class="min-w-0 flex-1 flex-row items-center" accessibilityLabel={`${label()}, ${footer()}`} accessibilityState={{ expanded: expanded() || !!ui.selection() }}
            onTouchStart={() => { suppressToggle = false; }} onLongPress={() => { suppressToggle = true; void openProjectMenu(); }} onPress={() => { if (suppressToggle) { suppressToggle = false; return; } toggle(); }}
            accessibilityActions={[{ name: 'activate' }]} onAccessibilityAction={e => { if (e.actionName === 'activate') toggle(); }} activeStyle={mobilePressActiveStyle('row')} style={{ height: 30, borderRadius: 7, paddingHorizontal: 4, gap: 6, ...mobilePressTransition('row') }}>
            <View class="shrink-0" style={projectChevronStyle(expanded() || !!ui.selection(), toggleSeq() > 0)}><Icon name="arrow-down-s" size={14} color={muted()} /></View>
            <View class="shrink-0"><NativeProjectIcon project={mark()} active={state().online && props.list.current()} size={15} fallback={<Icon name={configuredProjectIcon(project().icon ?? undefined) ?? ((project().paths?.length ?? 0) > 1 ? 'folders' : 'code-box')} size={15} color={taskProjectIconColor(project().color ?? undefined)} />} /></View>
            <Text class={state().online ? 'font-medium text-foreground' : 'font-medium text-muted-foreground'} style={{ flexShrink: 1, maxWidth: '60%', fontSize: 13, lineHeight: 17, numberOfLines: 1 }}>{label()}</Text>
            <View class="flex-row items-center min-w-0" style={{ gap: 2, flexShrink: 1 }}>
              <Icon name="computer" size={11} color={muted()} style={{ flexShrink: 0 }} />
              <Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, numberOfLines: 1, flexShrink: 1 }}>{isSwarmOffline() ? `${hostLabel()} · ${t('remoteProjects.state.offline')}` : hostLabel()}</Text>
            </View>
          </View>
          <If when={!!props.onNewRemoteSession}><Button testID={`projects-remote-new-${project().id}`} class="shrink-0 rounded-md items-center justify-center" style={{ width: 24, height: 24, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} disabled={!state().online} accessibilityLabel={t('mobile.sessions.newSessionAria')} onPress={() => { const d = props.list.draft(props.entry.key); if (d) { Haptics.impact('light'); void newSessionInWorkspace(d); } }}><Icon name="add" size={14} color={muted()} /></Button></If>
          <If when={supportsAnchoredActionMenu()} else={<Button testID={`projects-remote-menu-${project().id}`} class="shrink-0 rounded-md items-center justify-center" style={{ width: 24, height: 24, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} disabled={ui.pending()} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} onPress={() => { void openProjectMenu(); }}><Icon name="more-2" size={13} color={muted()} /></Button>}>
            <NativeActionMenuButton testID={`projects-remote-menu-${project().id}`} title={label()} class="shrink-0 rounded-md items-center justify-center" style={{ width: 24, height: 24 }} coverOffset={-24} disabled={ui.pending()} accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')} items={buildProjectMenuItemsList()} onSelect={action => { void runProjectMenuAction(action); }}><Icon name="more-2" size={13} color={muted()} /></NativeActionMenuButton>
          </If>
        </View>
      </If>
      <If when={!!ui.selection()}><View class="flex-row flex-wrap items-center gap-2 px-3">
        <Text class="text-muted-foreground">{t('sessions.sidebar.bulkActions.selectedCount', { count: selectedRows().length })}</Text>
        <Button class="min-h-9 px-2" disabled={ui.pending() || !state().online || !selectedRows().length} onPress={() => { void bulkAction('archive'); }}><Text class="text-foreground">{t('sessions.sidebar.bulkActions.archive')}</Text></Button>
        <Button class="min-h-9 px-2" disabled={ui.pending() || !state().online || !selectedRows().some(r => folders(r.directory).length)} onPress={() => { void bulkAction('folder'); }}><Text class="text-foreground">{t('sessions.sidebar.bulkActions.moveToFolder')}</Text></Button>
        <Button class="min-h-9 px-2" disabled={ui.pending() || !state().online || !selectedRows().length} onPress={() => { void bulkAction('delete'); }}><Text class="text-destructive">{t('sessions.sidebar.bulkActions.delete')}</Text></Button>
        <Button class="min-h-9 px-2" disabled={ui.pending()} onPress={() => setUi('selection', null)}><Text class="text-muted-foreground">{t('gitView.common.done')}</Text></Button>
      </View></If>
      <ProjectsCollapsible expanded={() => (expanded() || !!ui.selection()) && (treeRows().length > 0 || (state().online && (state().complete || state().hasMore)))} animateToken={toggleSeq} radius={sidebarMode() ? 8 : projectHomeGeometry.radius} style={() => sidebarMode() ? { paddingTop: 1, paddingBottom: 2 } : ({ paddingHorizontal: dimensions().groupsInset, paddingTop: dimensions().groupsTop, paddingBottom: dimensions().groupsBottom })}>
        {() => <View style={sidebarMode() ? undefined : { borderWidth: 1, borderColor: projectHomeDivider(token('foreground'), dark()), borderRadius: dimensions().groupRadius, overflow: 'hidden' }}>
            <Each of={treeMotion.entries()} key={e => e.key}>{(animated, idx) => {
              const node = () => animated().item;
              const row = () => node().row!, title = () => row().title.trim() || t('mobile.sessions.untitled'), folder = () => node().folder!;
              const titleGenerating = createSessionTitleGeneratingSignal(() => node().row?.metadata);
              const branch = computed(() => { state(); const w = props.list.worktree(props.entry.key, node().directory); return w ? formatWorktreeFooterLabel({ ...w, label: '' }) : null; });
              const rowSourceDevice = computed(() => {
                const r = node().row;
                if (!r) return undefined;
                const isSshHost = props.entry.host?.source === 'ssh';
                const containerHostName = resolveVerifiedSourceDeviceName({ remoteHostName: hostLabel(), isSshHost });
                return resolveSessionListSourceDeviceLabel({
                  sourceDeviceName: r.sourceDeviceName,
                  remoteHostName: hostLabel(),
                  isRemote: true,
                  isSshHost,
                  context: { containerHostName },
                });
              });
              const collapsed = () => state().summary?.folders?.collapsedFolderIds.includes(folder().id) === true, inset = () => (sidebarMode() ? 22 : dimensions().headerInset) + 12 * Math.min(6, node().depth);
              const rowActive = () => !ui.selection() && (wideSelected(row()) || isCurrentSession(row()));
              return <SessionListAnimatedRow controller={treeMotion} itemKey={() => animated().key} exiting={() => animated().exiting}>
              <If when={!!node().folder} else={<View>
                <View ref={ref => geometry.set(node().key, ref)} class={`flex-row items-center ${sidebarMode() ? `rounded-lg ${rowActive() ? 'bg-accent' : ''}` : ''}`} style={{ ...(sidebarMode() ? { marginVertical: 1 } : {}), opacity: ui.draggedKey() === node().key ? .3 : 1, transform: [{ translateY: ui.shifts()?.get(node().key) ?? 0 }], transitionProperty: 'transform', transitionDuration: ui.draggedKey() ? 200 : android ? 1 : 0 }}>
                  <View class="min-w-0 flex-1" {...sessionDragHandlers(drag, node().key, () => { dragTarget = props.entry.target; })}>
                    <Button testID={`projects-remote-session-${project().id}-${row().id}`} class="flex-1 flex-row items-center gap-2" accessibilityState={{ disabled: !state().online, selected: ui.selection() ? ui.selection()?.has(sessionKey(row())) : rowActive() }} accessibilityLabel={title()} disabled={!state().online} activeStyle={mobilePressActiveStyle('row')} onPressDown={() => { if (!drag?.claimed(node().key) && !ui.selection() && state().online) prefetchRemoteRow(row()); }} onPress={() => { if (drag?.consumeClick(node().key)) return; if (ui.selection()) { if (!ui.pending() && state().online) { Haptics.impact('light'); toggleSelected(row()); } } else openSession(row()); }} style={sidebarMode() ? { minHeight: branch() ? 42 : 32, paddingLeft: projectsSidebarRowInset + 12 * Math.min(6, node().depth), paddingRight: 4, paddingVertical: 4, gap: 6, ...mobilePressTransition('row') } : { minHeight: dimensions().rowHeight, ...dimensions().sessionMain, paddingLeft: dimensions().sessionMain.paddingLeft + 12 * Math.min(6, node().depth), ...mobilePressTransition('row') }}>
                      <If when={ui.selection()?.has(sessionKey(row()))} else={sidebarMode() ? null : <ProjectsSessionIndicator sessionID={row().id} active={props.list.current()} pinned={pinned().has(row().id)} indicator={resolveMobileSessionIndicator({ running: running(row().id), unread: !!unread(row().id)?.unreadCount, hasPendingQuestion: false, hasPendingPermission: false })} />}><Icon name="check" size={16} color={token('foreground')} /></If>
                      <View class="flex-1 min-w-0" style={{ gap: 2 * nativeDensity().scale }}>
                        <If when={sidebarMode()} else={
                          <View class="flex-row items-center min-w-0" style={{ gap: 4 * nativeDensity().scale }}>
                            <NativeShimmerText active={titleGenerating()} text={title()} class={`text-foreground ${unread(row().id)?.unreadCount || rowActive() ? 'font-medium' : 'font-normal'}`} shimmerBaseColor={muted()} highlightColor={String(token('foreground'))} style={{ ...projectHomeGeometry.sessionTitle, numberOfLines: 1, flexShrink: 1, color: token('foreground') }} current={props.list.current} />
                            <If when={!branch() ? rowSourceDevice() : undefined}>
                              {device => <View class="flex-row items-center min-w-0" style={{ gap: 2 * nativeDensity().scale, flexShrink: 1, maxWidth: '38%' }}><Icon name="computer" size={10 * nativeDensity().scale} color={muted()} style={{ flexShrink: 0 }} /><Text testID={`projects-remote-session-source-device-${project().id}-${row().id}`} class="min-w-0 text-muted-foreground" style={{ ...projectHomeGeometry.sessionMeta, flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>{device()}</Text></View>}
                            </If>
                          </View>
                        }>
                          <View class="flex-row items-center min-w-0" style={{ gap: 6 }}>
                            <If when={!running(row().id) && !!unread(row().id)?.unreadCount}><ProjectsSidebarUnreadDot sessionID={row().id} /></If>
                            <If when={!running(row().id) && pinned().has(row().id)}><Icon name="pushpin" size={12} color={muted()} /></If>
                            <NativeShimmerText active={titleGenerating()} text={title()} class={`text-foreground ${rowActive() ? 'font-medium' : 'font-normal'}`} shimmerBaseColor={muted()} highlightColor={String(token('foreground'))} style={{ fontSize: 13, lineHeight: 17, numberOfLines: 1, flexShrink: 1, color: token('foreground') }} current={props.list.current} />
                            <If when={!branch() ? rowSourceDevice() : undefined}>
                              {device => <View class="flex-row items-center min-w-0" style={{ gap: 2, flexShrink: 1, maxWidth: '38%' }}><Icon name="computer" size={10} color={muted()} style={{ flexShrink: 0 }} /><Text testID={`projects-remote-session-source-device-${project().id}-${row().id}`} class="min-w-0 text-muted-foreground" style={{ fontSize: 10, lineHeight: 14, flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>{device()}</Text></View>}
                            </If>
                          </View>
                        </If>
                        <If when={branch()}><View class="flex-row items-center min-w-0" style={{ gap: 4 * nativeDensity().scale, opacity: .7 }}><Icon name="git-branch" size={10 * nativeDensity().scale} color={muted()} /><Text class="flex-1 min-w-0 text-muted-foreground" style={{ ...projectHomeGeometry.branch, numberOfLines: 1 }}>{branch()}</Text><If when={rowSourceDevice()}>{device => <View class="flex-row items-center min-w-0" style={{ gap: 2 * nativeDensity().scale, flexShrink: 1, maxWidth: '42%' }}><Icon name="computer" size={10 * nativeDensity().scale} color={muted()} style={{ flexShrink: 0 }} /><Text testID={`projects-remote-session-source-device-${project().id}-${row().id}`} class="min-w-0 text-muted-foreground" style={{ ...projectHomeGeometry.branch, flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>{device()}</Text></View>}</If></View></If>
                      </View>
                      <If when={sidebarMode()} else={<If when={row().updated > 0}><Text class="shrink-0 text-muted-foreground" style={projectHomeGeometry.sessionMeta}>{formatRelativeShort(row().updated)}</Text></If>}><ProjectsSidebarTrailingStatus sessionID={row().id} active={props.list.current()} time={row().updated > 0 ? formatRelativeShort(row().updated) : ''} indicator={resolveMobileSessionIndicator({ running: running(row().id), unread: !!unread(row().id)?.unreadCount, hasPendingQuestion: false, hasPendingPermission: false })} /></If>
                    </Button>
                  </View>
                  <If when={!ui.selection()}>
                    <If when={supportsAnchoredActionMenu()} else={<Button class={sidebarMode() ? 'shrink-0 rounded-md items-center justify-center' : 'shrink-0 rounded-full items-center justify-center'} style={sidebarMode() ? { width: 24, height: 24, marginRight: 2, ...mobilePressTransition('icon') } : { width: 36, height: 36, marginRight: 4 * nativeDensity().scale, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} disabled={!state().online || ui.pending()} accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPress={() => { void openSessionMenu(row()); }}><Icon name="more-2" size={sidebarMode() ? 13 : 14} color={muted()} /></Button>}>
                      <NativeActionMenuButton title={title()} class={sidebarMode() ? 'shrink-0 rounded-md items-center justify-center' : 'shrink-0 rounded-full items-center justify-center'} style={sidebarMode() ? { width: 24, height: 24, marginRight: 2 } : { width: 36, height: 36, marginRight: 4 * nativeDensity().scale }} coverOffset={sidebarMode() ? -24 : -36} disabled={!state().online || ui.pending()} accessibilityLabel={t('sessions.sidebar.session.menu.label')} items={buildSessionMenuItemsList(row())} onSelect={action => { void runSessionMenuAction(row(), action); }}><Icon name="more-2" size={sidebarMode() ? 13 : 14} color={muted()} /></NativeActionMenuButton>
                    </If>
                  </If>
                </View>
                <If when={!sidebarMode() && !wideLayout() && !ui.selection() && (row().hasChildren ?? indexed().get(row().id)?.hasChildren) !== false}><RemoteSessionChildren target={() => props.list.open(props.entry.key, row())} list={props.list} depth={1} onOpen={openTarget} onMenu={openSessionMenu} menuItems={buildSessionMenuItemsList} onMenuSelect={runSessionMenuAction} /></If>
                <If when={!sidebarMode() && (idx() < treeMotion.entries().length - 1 || showFewer() || showMore())}><View style={{ height: 1, pointerEvents: 'none', backgroundColor: projectHomeDivider(token('foreground'), dark(), 'row') }} /></If>
              </View>}>
                <View class="flex-row items-center" style={{ minHeight: sidebarMode() ? 30 : dimensions().rowHeight, paddingLeft: inset(), paddingRight: sidebarMode() ? 2 : dimensions().headerInset }}>
                  <Button class="flex-1 flex-row items-center gap-2" style={mobilePressTransition('row')} activeStyle={mobilePressActiveStyle('row')} accessibilityState={{ expanded: !collapsed() }} disabled={!state().online || ui.pending()} onPress={() => { const d = props.list.draft(props.entry.key, node().directory), fid = folder().id; if (!d) return; Haptics.impact('light'); void changeFolders(d.remote, p => { p.collapsedFolderIds = p.collapsedFolderIds.includes(fid) ? p.collapsedFolderIds.filter(i => i !== fid) : [...p.collapsedFolderIds, fid]; }); }}><View style={projectChevronStyle(!collapsed())}><Icon name="arrow-down-s" size={sidebarMode() ? 14 : 15} color={muted()} /></View><Text class="text-foreground" style={{ fontSize: sidebarMode() ? 13 : undefined, numberOfLines: 1 }}>{folder().name}</Text></Button>
                  <If when={!!props.onNewRemoteSession}><Button class={sidebarMode() ? 'size-7 items-center justify-center rounded-md' : 'size-8 items-center justify-center rounded-full'} style={mobilePressTransition('icon')} activeStyle={mobilePressActiveStyle('icon')} disabled={!state().online || ui.pending()} accessibilityLabel={t('sessions.sidebar.folderItem.newSessionAria', { folderName: folder().name })} onPress={() => { const d = props.list.draft(props.entry.key, node().directory); if (!d) return; Haptics.impact('light'); props.onNewRemoteSession?.({ ...d, folderId: folder().id }); }}><Icon name="add" size={sidebarMode() ? 14 : 15} color={muted()} /></Button></If>
                  <If when={supportsAnchoredActionMenu()} else={<Button class={sidebarMode() ? 'size-7 items-center justify-center rounded-md' : 'size-8 items-center justify-center rounded-full'} style={mobilePressTransition('icon')} activeStyle={mobilePressActiveStyle('icon')} disabled={!state().online || ui.pending()} accessibilityLabel={folder().name} onPress={() => { void openFolderMenu(node().directory, folder()); }}><Icon name="more-2" size={sidebarMode() ? 13 : 15} color={muted()} /></Button>}>
                    <NativeActionMenuButton title={folder().name} class={sidebarMode() ? 'size-7 items-center justify-center rounded-md' : 'size-8 items-center justify-center rounded-full'} coverOffset={sidebarMode() ? -28 : -32} disabled={!state().online || ui.pending()} accessibilityLabel={folder().name} items={folderMenuItems} onSelect={action => runFolderMenuAction(node().directory, folder(), action)}><Icon name="more-2" size={sidebarMode() ? 13 : 15} color={muted()} /></NativeActionMenuButton>
                  </If>
                </View>
              </If>
              </SessionListAnimatedRow>;
            }}</Each>
            <ProjectsPagination showFewer={state().online && showFewer()} showMore={state().online && showMore()} fewerTestID={`projects-remote-fewer-${project().id}`} moreTestID={`projects-remote-more-${project().id}`} onFewer={() => setUi('visibleLimit', defaultVisible)} onMore={showNextPage} style={sidebarMode() ? undefined : dimensions().pagination} loading={state().loading} sidebar={sidebarMode()} />
            <If when={state().online && state().complete && treeRows().length === 0}><Text class="px-3 py-2 text-muted-foreground" style={projectHomeGeometry.meta}>{t('mobile.sessions.empty.noSessionsTitle')}</Text></If>
          </View>}
      </ProjectsCollapsible>
      <If when={ui.overlay() !== null}><Overlay onCancel={() => drag?.cancel()} style={{ position: 'absolute', top: ui.overlay()?.y ?? 0, left: ui.overlay()?.x ?? 0, width: ui.overlay()?.width ?? 0, height: ui.overlay()?.height ?? 0, pointerEvents: 'none' }}><View class="flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-card px-3"><Icon name="chat-thread" size={16} /><Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{draggedTitle()}</Text></View></Overlay></If>
    </>}>
      <Each of={rows().slice(0, defaultVisible)} key={r => JSON.stringify([r.directory, r.id])}>{row => {
        const summary = () => indexed().get(row().id), hasUnread = () => !!unread(row().id)?.unreadCount;
        const titleGenerating = createSessionTitleGeneratingSignal(() => row().metadata);
        const startedAt = () => running(row().id) && summary() ? readRemoteTaskRunStartedAt(summary()!) ?? undefined : undefined;
        const pinnedCheckout = computed(() => {
          state();
          const co = props.list.checkout?.(props.entry.key, row().directory);
          return resolvePinnedSessionCheckout({
            session: row(),
            projectPath: project().path,
            projectPaths: project().paths,
            projectLabel: label(),
            indexedCheckout: co ? { path: co.path, linked: co.linked, branch: co.branch || null } : undefined,
          });
        });
        const actions = computed((): TaskRailAction[] => row().archived ? [{ id: 'restore', icon: 'undo-2', label: 'sessions.sidebar.session.menu.unsettle', disabled: ui.pending(), fullSwipe: true }] : [
          { id: 'read', icon: hasUnread() ? 'mail-open' : 'mail', label: hasUnread() ? 'sessions.sidebar.session.menu.markRead' : 'sessions.sidebar.session.menu.markUnread', disabled: ui.pending(), fullSwipe: false },
          { id: 'pin', icon: pinned().has(row().id) ? 'unpin' : 'pushpin', label: pinned().has(row().id) ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin', disabled: ui.pending() },
          { id: 'settle', icon: 'archive', label: 'sessions.sidebar.bulkActions.archive', disabled: ui.pending(), destructive: true, fullSwipe: true },
        ]);
        const rowCorners = () => { const c = projectHomeGeometry.groupRadius - 1; return { borderTopLeftRadius: props.first ? c : 0, borderTopRightRadius: props.first ? c : 0, borderBottomLeftRadius: props.divider ? 0 : c, borderBottomRightRadius: props.divider ? 0 : c }; };
        const pinnedActive = () => wideSelected(row());
        const resolvedSourceDevice = () => resolveVerifiedSourceDeviceName({ sourceDeviceName: row().sourceDeviceName, remoteHostName: hostLabel(), isSshHost: props.entry.host?.source === 'ssh' });
        if (props.compact) return <View class={sidebarMode() ? 'overflow-hidden rounded-lg' : 'overflow-hidden'} style={sidebarMode() ? { marginVertical: 1 } : rowCorners()}>
          <View class={`flex-row items-center ${sidebarMode() && pinnedActive() ? 'bg-accent' : 'bg-transparent'}`} style={{ minHeight: sidebarMode() ? 42 : dimensions().rowHeight }}>
            <View class="min-w-0 flex-1" {...(props.taskDrag?.dragHandlers ?? {})}>
              <Button testID={`projects-remote-pinned-session-${project().id}-${row().id}`} class="flex-1 flex-row items-center bg-transparent" style={sidebarMode() ? { minHeight: 42, paddingLeft: 8, paddingRight: 4, paddingVertical: 4, gap: 6, ...mobilePressTransition('row') } : { minHeight: dimensions().rowHeight, ...dimensions().sessionMain, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')} disabled={!state().online} accessibilityState={{ disabled: !state().online }} onPressDown={() => { if (!props.taskDrag?.dragClaimed?.() && state().online) prefetchRemoteRow(row()); }} onPress={() => { if (props.taskDrag?.consumeDragClick?.()) return; openSession(row()); }}>
                <If when={!sidebarMode()}><ProjectsSessionIndicator sessionID={row().id} active={props.list.current()} pinned indicator={resolveMobileSessionIndicator({ running: running(row().id), unread: hasUnread(), hasPendingQuestion: false, hasPendingPermission: false })} /></If>
                <View class="flex-1 min-w-0" style={{ gap: 2 * nativeDensity().scale }}>
                  <View class="flex-row items-center" style={{ gap: 4 * nativeDensity().scale }}>
                    <Icon name="computer" size={11 * nativeDensity().scale} color={muted()} style={{ flexShrink: 0 }} />
                    <If when={sidebarMode() && !running(row().id) && hasUnread()}><ProjectsSidebarUnreadDot sessionID={row().id} /></If>
                    <If when={sidebarMode()}><Icon name="pushpin" size={12} color={muted()} style={{ flexShrink: 0 }} /></If>
                    <NativeShimmerText active={titleGenerating()} text={row().title.trim() || t('mobile.sessions.untitled')} class={`text-foreground ${(sidebarMode() ? pinnedActive() : hasUnread() || pinnedActive()) ? 'font-medium' : 'font-normal'}`} shimmerBaseColor={muted()} highlightColor={String(token('foreground'))} style={{ numberOfLines: 1, flexShrink: 1, color: token('foreground'), ...(sidebarMode() ? { fontSize: 13, lineHeight: 17 } : projectHomeGeometry.sessionTitle) }} current={() => state().online} />
                  </View>
                  <ProjectsPinnedSubtitle sessionID={row().id} projectLabel={label()} checkout={pinnedCheckout()} sourceDeviceName={resolvedSourceDevice()} />
                </View>
                <If when={sidebarMode()} else={<If when={(row().activity || row().updated) > 0}><Text class="shrink-0 text-muted-foreground" style={projectHomeGeometry.sessionMeta}>{formatRelativeShort(row().activity || row().updated)}</Text></If>}><ProjectsSidebarTrailingStatus sessionID={row().id} active={props.list.current()} time={(row().activity || row().updated) > 0 ? formatRelativeShort(row().activity || row().updated) : ''} indicator={resolveMobileSessionIndicator({ running: running(row().id), unread: hasUnread(), hasPendingQuestion: false, hasPendingPermission: false })} /></If>
              </Button>
            </View>
            <If when={supportsAnchoredActionMenu()} else={<Button testID={`projects-remote-pinned-menu-${project().id}-${row().id}`} class={sidebarMode() ? 'shrink-0 rounded-md items-center justify-center' : 'shrink-0 rounded-full items-center justify-center'} style={sidebarMode() ? { width: 24, height: 24, marginRight: 2, ...mobilePressTransition('icon') } : { width: 36, height: 36, marginRight: 4 * nativeDensity().scale, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} disabled={!state().online || ui.pending()} accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPress={() => { props.taskDrag?.cancelDrag?.(); void openSessionMenu(row()); }}><Icon name="more-2" size={sidebarMode() ? 13 : 14} color={muted()} /></Button>}>
              <NativeActionMenuButton testID={`projects-remote-pinned-menu-${project().id}-${row().id}`} title={row().title} class={sidebarMode() ? 'shrink-0 rounded-md items-center justify-center' : 'shrink-0 rounded-full items-center justify-center'} style={sidebarMode() ? { width: 24, height: 24, marginRight: 2 } : { width: 36, height: 36, marginRight: 4 * nativeDensity().scale }} coverOffset={sidebarMode() ? -24 : -36} disabled={!state().online || ui.pending()} accessibilityLabel={t('sessions.sidebar.session.menu.label')} items={buildSessionMenuItemsList(row())} onOpenChange={open => { if (open) props.taskDrag?.cancelDrag?.(); }} onSelect={action => { void runSessionMenuAction(row(), action); }}><Icon name="more-2" size={sidebarMode() ? 13 : 14} color={muted()} /></NativeActionMenuButton>
            </If>
          </View>
          <If when={!sidebarMode() && !!props.divider}><View style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 1, pointerEvents: 'none', backgroundColor: projectHomeDivider(token('foreground'), dark(), 'row') }} /></If>
        </View>;
        return <ProjectsTaskCard sidebar={sidebarMode()} id={row().id} identity={JSON.stringify([props.entry.key, row().directory, row().id])} title={row().title || t('mobile.sessions.untitled')} titleGenerating={titleGenerating()} project={label()} remoteHostName={hostLabel()} sourceDeviceName={resolvedSourceDevice()} projectIcon={project().icon ?? undefined} projectColor={project().color ?? undefined} projectMark={mark()} branch={pinnedCheckout()?.kind === 'branch' ? pinnedCheckout()!.label : undefined} pathLabel={pinnedCheckout()?.kind === 'worktree' ? pinnedCheckout()!.label : undefined} multiPath={(project().paths?.length ?? 0) > 1} activity={formatRelativeShort(row().activity)} startedAt={startedAt()} unread={hasUnread()} pinned={pinned().has(row().id)} indicator={resolveMobileSessionIndicator({ running: running(row().id), unread: hasUnread(), hasPendingQuestion: false, hasPendingPermission: false })} current={state().online} selected={!props.selected ? (wideLayout() ? wideSelected(row()) : undefined) : !!props.entry.target && props.selected({ ...props.entry.target, sessionId: row().id, directory: row().directory, title: row().title, projectId: project().id, remoteProjectId: project().remoteProjectId, projectDirectory: project().path, projectPaths: project().paths ?? [project().path] })} actions={actions()} revealed={props.revealed} onReveal={props.onReveal} onAction={a => runTaskAction(row(), a)} onSelect={() => openSession(row())} onMenu={() => { void openSessionMenu(row()); }} menuItems={supportsAnchoredActionMenu() ? buildSessionMenuItemsList(row()) : undefined} onMenuSelect={action => { void runSessionMenuAction(row(), action); }} {...(props.taskDrag ?? {})} />;
      }}</Each>
    </If>
    <NativeToast testID="projects-remote-notice" message={ui.notice()} active={props.list.current()} />
    <If when={editorMounted()}><ProjectsRenameSheet open={!!ui.editor() && props.list.current()} title={ui.editor()?.label ?? t('sessions.sidebar.session.menu.rename')} value={ui.nextTitle()} pending={ui.pending()} smartTitleTestID="projects-remote-session-smart-title" onChange={v => setUi('nextTitle', v)} onDismiss={() => setUi('editor', null)} onClose={() => { if (!ui.editor()) { editorUnmountTimer.clear(); editorMounted.set(false); } }} onSave={() => ui.editor()?.save(ui.nextTitle().trim())} onSmartTitle={ui.editor()?.smartTitle} /></If>
    <Each of={ui.worktree() ? [ui.worktree()!] : []}>{draft => <RemoteWorktreeSheet list={props.list} draft={draft()} onClose={() => setUi('worktree', null)} onCreated={path => { setUi('worktree', null); props.onNewRemoteSession?.({ ...draft(), directory: path }); }} />}</Each>
    <Each of={ui.removingWorktree() ? [ui.removingWorktree()!] : []}>{removal => <RemoteWorktreeRemovalSheet list={props.list} projectKey={props.entry.key} removal={removal()} onClose={() => setUi('removingWorktree', null)} />}</Each>
    <Each of={ui.editingProject() ? [ui.editingProject()!] : []}>{ed => <RemoteProjectEdit list={props.list} entry={props.entry} draft={ed().draft} section={ed().section} onClose={() => setUi('editingProject', null)} />}</Each>
  </View>;
}

function RemoteWorktreeRemovalSheet(props: { list: RemoteList; projectKey: string; removal: WorktreeRemoval; onClose: () => void }) {
  const { tree, target } = props.removal, op = props.list.capture(target), label = tree.branch || nameOf(tree.path);
  const current = () => op.current() && sameTarget(props.list.draft(props.projectKey)?.remote, target);
  const [st, setSt] = createStore({ dirty: false, ready: false, pending: false, error: false, local: false, remote: false, branchRemoved: false });
  async function check() {
    setSt({ error: false, ready: false });
    try {
      const [primary, status] = await Promise.all([op.request(`/api/git/primary-root?${query(tree.projectDirectory)}`), op.request(`/api/git/status?${query(tree.path)}`)]);
      if (!current()) return;
      const root = text(record(primary).root), isClean = record(status).isClean;
      if (!root || normalizeDirectoryKey(root) === normalizeDirectoryKey(tree.path) || typeof isClean !== 'boolean') throw new Error('Invalid linked worktree status');
      setSt({ dirty: !isClean, ready: true });
    } catch { if (current()) setSt('error', true); }
  }
  async function remove() {
    const latest = props.list.worktree(props.projectKey, tree.directory); if (!current() || !st.ready() || st.pending() || latest?.path !== tree.path || latest.branch !== tree.branch) return;
    setSt({ pending: true, error: false });
    try {
      if (!await archiveWorktreeSessions({ ...op, current }, tree.path)) return;
      if (st.remote() && !st.branchRemoved() && tree.branch) { if (record(await op.request(`/api/git/remote-branches?${query(tree.projectDirectory)}`, 'DELETE', { branch: tree.branch.replace(/^refs\/heads\//, '') })).success !== true) throw new Error('Remote branch removal failed'); setSt('branchRemoved', true); }
      if (!current()) return;
      if (record(await op.request(`/api/git/worktrees?${query(tree.projectDirectory)}`, 'DELETE', { directory: tree.path, deleteLocalBranch: !!tree.branch && st.local() })).success !== true) throw new Error('Worktree removal failed');
      if (current()) { props.onClose(); void props.list.refresh(); }
    } catch { if (current()) setSt('error', true); } finally { setSt('pending', false); }
  }
  void check();
  return <NativeSheet open={current()} detents={[.55]} viewportDetents closeOnSwipe={!st.pending()} onOpenChange={e => { if (!e.open && !st.pending()) props.onClose(); }} popupClass="bg-background p-5 gap-3">
    <Text class="text-xl font-semibold text-foreground">{t('mobile.projectEdit.deleteWorktreeTitle')}</Text><Text class="text-sm text-muted-foreground">{t('mobile.projectEdit.deleteWorktreeConfirm', { name: label })}</Text>
    <If when={st.dirty()}><Text class="text-sm text-foreground">{t('mobile.projectEdit.deleteWorktreeDirty')}</Text></If>
    <If when={!!tree.branch}><View><SettingsToggleRow label={t('mobile.projectEdit.deleteLocalBranch')} checked={st.local()} onChange={v => setSt('local', v)} disabled={st.pending()} /><SettingsToggleRow label={t('mobile.projectEdit.deleteRemoteBranch')} checked={st.remote()} onChange={v => setSt('remote', v)} disabled={st.pending() || st.branchRemoved()} /></View></If>
    <If when={st.error()}><Text class="text-sm text-destructive">{t('sessions.sidebar.sessionDialogs.worktree.errorRemoveTitle')}</Text><If when={!st.ready()}><Button class={settingsAction} onPress={() => { void check(); }}><Text class="text-foreground">{t('remoteProjects.retry')}</Text></Button></If></If>
    <Button testID="projects-remote-worktree-delete-confirm" class={settingsAction} disabled={!st.ready() || st.pending()} onPress={() => { void remove(); }}><Text class="text-destructive">{t('mobile.projectEdit.deleteWorktreeConfirmButton')}</Text></Button>
    <Button class={settingsAction} disabled={st.pending()} onPress={props.onClose}><Text class="text-muted-foreground">{t('gitView.common.cancel')}</Text></Button>
  </NativeSheet>;
}

function RemoteSessionChildren(props: { target: () => RemoteProjectSessionTarget | undefined; list: RemoteList; depth: number; onOpen: (t: RemoteProjectSessionTarget) => void; onMenu: (row: ReturnType<typeof readRemoteSessionPage>['rows'][number], resolve: () => RemoteProjectSessionTarget | undefined) => Promise<void>; menuItems?: (row: ReturnType<typeof readRemoteSessionPage>['rows'][number], resolve: () => RemoteProjectSessionTarget | undefined) => NativeActionMenuItem[]; onMenuSelect?: (row: ReturnType<typeof readRemoteSessionPage>['rows'][number], action: string | null, resolve: () => RemoteProjectSessionTarget | undefined) => Promise<void> }) {
  const [st, setSt] = createStore({ opened: false, busy: false, failed: false, rows: [] as ReturnType<typeof readRemoteSessionPage>['rows'], next: null as string | null });
  let reqId = 0, loadedFor: RemoteProjectSessionTarget | undefined; cleanup(() => { reqId++; });
  const currentRows = () => { const t = props.target(); return t && loadedFor?.sessionId === t.sessionId && loadedFor.directory === t.directory && sameTarget(loadedFor, t) ? st.rows() : []; };
  async function load(more = false) {
    const parent = props.target(); if (!parent || st.busy() || (more && !st.next())) return;
    const turn = ++reqId, op = props.list.capture(parent), cursor = more ? st.next() : null;
    const isCur = () => { const c = props.target(); return turn === reqId && op.current() && c?.sessionId === parent.sessionId && c.directory === parent.directory && sameTarget(c, parent); };
    setSt({ busy: true, failed: false });
    try {
      const parsed = readRemoteSessionPage(await op.request(`/api/session?${query(parent.directory)}&parentID=${encodeURIComponent(parent.sessionId)}&limit=30&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), parent.directory, false, parent.sessionId);
      if (!isCur()) return; loadedFor = parent;
      setSt({ rows: [...new Map([...(more ? currentRows() : []), ...parsed.rows].map(r => [r.id, r])).values()], next: parsed.cursor !== cursor ? parsed.cursor : null });
    } catch { if (isCur()) setSt('failed', true); } finally { if (turn === reqId) setSt('busy', false); }
  }
  return <View style={{ paddingLeft: Math.min(props.depth, 6) * 12 }}>
    <Button class="min-h-8 px-3" style={mobilePressTransition('row')} activeStyle={mobilePressActiveStyle('row')} disabled={!props.target() || st.busy()} onPress={() => { Haptics.impact('light'); const next = !st.opened(); setSt('opened', next); if (next) void load(); }}><Text class="text-xs text-muted-foreground">{t(st.opened() ? 'sessions.sidebar.session.subsessions.collapse' : 'sessions.sidebar.session.subsessions.expand')}</Text></Button>
    <If when={st.opened() && !!props.target()}>
      <Each of={currentRows()} key={r => r.id}>{row => {
        const child = () => { const p = props.target(); return p ? { ...p, sessionId: row().id, directory: row().directory, title: row().title } : undefined; };
        return <View><View class="flex-row items-center"><Button class="min-h-9 min-w-0 flex-1 px-3" style={mobilePressTransition('row')} activeStyle={mobilePressActiveStyle('row')} onPress={() => { const t = child(); if (t) props.onOpen(t); }}><Text class="text-foreground" style={{ numberOfLines: 1 }}>{row().title || t('sessions.sidebar.session.untitled')}</Text></Button><If when={supportsAnchoredActionMenu() && props.menuItems && props.onMenuSelect} else={<Button class="size-8 items-center justify-center rounded-full" style={mobilePressTransition('icon')} activeStyle={mobilePressActiveStyle('icon')} accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPress={() => { void props.onMenu(row(), child); }}><Icon name="more-2" size={14} color={muted()} /></Button>}><NativeActionMenuButton title={row().title || t('sessions.sidebar.session.untitled')} class="size-8 items-center justify-center rounded-full" coverOffset={-32} accessibilityLabel={t('sessions.sidebar.session.menu.label')} items={props.menuItems!(row(), child)} onSelect={action => { void props.onMenuSelect!(row(), action, child); }}><Icon name="more-2" size={14} color={muted()} /></NativeActionMenuButton></If></View><If when={row().hasChildren !== false}><RemoteSessionChildren target={child} list={props.list} depth={1} onOpen={props.onOpen} onMenu={props.onMenu} menuItems={props.menuItems} onMenuSelect={props.onMenuSelect} /></If></View>;
      }}</Each>
      <If when={st.failed() || !!st.next()}><Button class="min-h-8 px-3" style={mobilePressTransition('row')} activeStyle={mobilePressActiveStyle('row')} disabled={st.busy()} onPress={() => { Haptics.impact('light'); void load(!!st.next()); }}><Text class="text-muted-foreground">{t(st.failed() ? 'remoteProjects.retry' : 'remoteProjects.showMore')}</Text></Button></If>
    </If>
  </View>;
}

const sameProjectIcon = (v: unknown, exp: unknown) => exp == null ? v == null : record(v).mime === record(exp).mime && record(v).updatedAt === record(exp).updatedAt && record(v).source === record(exp).source;
const projectIconMime = (type: string, name: string) => ['image/png', 'image/jpeg', 'image/svg+xml'].includes(type) ? type : ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml' } as Record<string, string>)[name.split('.').pop()?.toLowerCase() ?? ''];

function RemoteProjectEdit(props: { list: RemoteList; entry: RemoteProjectEntry; draft: RemoteProjectDraftTarget; section: 'identity' | 'paths'; onClose: () => void }) {
  const project = props.entry.project, op = props.list.capture(props.draft.remote), editingPaths = props.section === 'paths', initialPaths = project.paths ?? [], projectRoute = `/projects/${encodeURIComponent(project.id)}`;
  const current = () => op.current() && sameTarget(props.list.draft(props.entry.key)?.remote, props.draft.remote), lane = { ...op, current };
  const initial = { label: props.draft.project.name, icon: project.icon ?? null as string | null, color: project.color ?? null as string | null, iconBackground: project.iconBackground ?? null as string | null };
  const [st, setSt] = createStore({ ...initial, paths: [...initialPaths], pending: false, error: '', currentImage: project.iconImage ?? null as RemoteProject['iconImage'] | null, iconWrite: null as { image: NonNullable<RemoteProject['iconImage']> | null } | null });
  const name = () => st.label()?.trim() ?? '', bg = () => st.iconBackground()?.trim() || null, disabled = () => st.pending() || !current();
  const identityChanged = () => !!name() && (!bg() || /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(bg()!)) && (st.label() !== initial.label || st.icon() !== initial.icon || st.color() !== initial.color || st.iconBackground() !== initial.iconBackground);
  const canSave = () => !disabled() && (editingPaths ? st.paths().length > 0 && !sameWorkspacePaths(initialPaths, st.paths()) : st.iconWrite() !== null || identityChanged());
  const publishIcon = async (write: NonNullable<ReturnType<typeof st.iconWrite>>) => {
    const saved = record(record(await lane.request(projectRoute, 'PATCH', { iconImage: write.image })).project);
    if (saved.id !== project.id || !sameProjectIcon(saved.iconImage, write.image)) throw new Error('Remote project icon metadata was not confirmed');
    if (current()) { setSt({ currentImage: write.image, iconWrite: null }); void props.list.refresh(); }
  };
  const openDirectory = async (path?: string, add = false) => { try { setSt('error', ''); const dir = await listWorkspaceDirectory(lane, path); if (add && !st.paths().includes(dir.path)) setSt('paths', [...st.paths(), dir.path]); return dir; } catch { if (current()) setSt('error', t('native.feedback.operation')); } };
  async function save() {
    if (!canSave()) return; setSt({ pending: true, error: '' });
    try {
      const icon = st.iconWrite(); if (icon) return await publishIcon(icon);
      const desired = { label: name(), icon: st.icon(), color: st.color(), iconBackground: bg() };
      const patch = editingPaths ? { paths: st.paths() } : { ...Object.fromEntries(Object.entries(desired).filter(([k, v]) => initial[k as keyof typeof initial] !== v)), ...(st.currentImage() && desired.icon !== initial.icon ? { iconImage: null } : {}) };
      const saved = record(record(await lane.request(projectRoute, 'PATCH', patch)).project);
      if (saved.id !== project.id || (editingPaths ? !sameWorkspacePaths(Array.isArray(saved.paths) ? saved.paths : null, st.paths()) : Object.entries(patch).some(([k, v]) => k === 'iconImage' ? !sameProjectIcon(saved.iconImage, v) : (saved[k] ?? null) !== v))) throw new Error('Remote project update was not confirmed');
      if (current()) { props.onClose(); void props.list.refresh(); }
    } catch { if (current()) setSt('error', t(editingPaths ? 'workspace.paths.toast.updateFailed' : 'native.feedback.operation')); } finally { setSt('pending', false); }
  }
  async function pickProjectIcon() {
    if (platform.os === 'android') {
      const res = await host.call('runtime.pickAttachment', { kind: 'project-icon', requestId: id(), expectedHost: op.scope }, { timeout: 0 });
      if (res === null || !current()) return;
      const p = record(res), mime = projectIconMime(text(p.mime), text(p.name)); if (!mime || typeof p.base64 !== 'string' || !p.base64) throw new Error('Invalid project icon');
      return `data:${mime};base64,${p.base64}`;
    }
    const [picked] = await Picker.pickFiles({ maxSize: 5 * 1024 * 1024, filters: [{ name: t('settings.projects.page.field.projectIcon'), extensions: ['png', 'jpg', 'jpeg', 'svg'] }] });
    if (!picked || !current()) return;
    const mime = projectIconMime(picked.type, picked.name); if (!picked.file || !picked.size || !mime) throw new Error('Invalid project icon');
    const bytes = new Uint8Array(await picked.file.arrayBuffer()), chunks: string[] = [];
    for (let off = 0; off < bytes.length; off += 12288) chunks.push(btoa(String.fromCharCode(...bytes.subarray(off, off + 12288))));
    return `data:${mime};base64,${chunks.join('')}`;
  }
  const iconNotFound = signal(false);
  async function changeImage(action: 'upload' | 'discover' | 'remove') {
    if (disabled() || st.iconWrite()) return; setSt({ pending: true, error: '' });
    iconNotFound.set(false);
    const route = `/api/projects/${encodeURIComponent(project.remoteProjectId)}/icon`;
    try {
      const payload = action === 'upload' ? await pickProjectIcon() : undefined; if ((action === 'upload' && !payload) || !current()) return;
      const res = record(await lane.request(action === 'discover' ? `${route}/discover` : route, action === 'upload' ? 'PUT' : action === 'discover' ? 'POST' : 'DELETE', action === 'upload' ? { dataUrl: payload } : action === 'discover' ? { force: false } : undefined));
      const updated = record(res.project); if (updated.id !== project.remoteProjectId) throw new Error('Remote icon update was not confirmed');
      const image = parseRemoteProject({ ...project, iconImage: updated.iconImage ?? null }).iconImage; if (action === 'remove' ? image !== null : !image) throw new Error('Invalid remote icon receipt');
      const write = { image: image ?? null }; setSt('iconWrite', write); await publishIcon(write);
    } catch (error) {
      if (!current()) return;
      if (action === 'discover' && record(error).code === 'icon_not_found') iconNotFound.set(true);
      else setSt('error', t(action === 'upload' ? 'settings.projects.page.toast.uploadIconFailed' : action === 'discover' ? 'settings.projects.page.toast.discoverIconFailed' : 'native.feedback.operation'));
    }
    finally { setSt('pending', false); }
  }
  const none = { value: '', title: t('projectEditDialog.option.none') };
  return <NativeSheet open={current()} detents={[.82]} viewportDetents closeOnSwipe={!st.pending()} closeOnBackdropPress={!st.pending()} closeOnEscape={!st.pending()} onOpenChange={e => { if (!e.open && !st.pending()) props.onClose(); }} popupClass="bg-background">
    <Scroll testID="remote-project-edit-scroll" class="flex-1" style={{ minHeight: 0 }} keyboardShouldPersistTaps="handled" contentStyle={{ padding: 16, gap: 12 }}>
      <If when={editingPaths} else={<SettingsGroup label={t('projectEditDialog.title')}>
        <SettingsRow label={t('projectEditDialog.field.name')}><SettingsTextInput accessibilityLabel={t('projectEditDialog.field.name')} value={st.label() ?? ''} disabled={disabled()} onChange={v => setSt('label', v)} /></SettingsRow>
        <SettingsRow label={t('projectEditDialog.field.color')} separated><SettingsSelect label={t('projectEditDialog.field.color')} value={st.color() ?? ''} items={[none, ...settingsProjectColors.map(v => ({ value: v, title: v }))]} disabled={disabled()} onChange={v => setSt('color', v || null)} /></SettingsRow>
        <SettingsRow label={t('projectEditDialog.field.icon')} separated><SettingsSelect label={t('projectEditDialog.field.icon')} value={st.icon() ?? ''} items={[none, ...Object.keys(settingsProjectIcons).map(v => ({ value: v, title: v }))]} disabled={disabled()} onChange={v => setSt('icon', v || null)} /></SettingsRow>
        <If when={st.currentImage()}>{image => <NativeProjectIcon project={{ id: project.remoteProjectId, iconImage: image(), remote: props.draft.remote }} active={current()} size={28} fallback={<Icon name="code-box" size={20} color={muted()} />} />}</If>
        <If when={st.currentImage()?.source !== 'custom'}><View class="flex-row flex-wrap gap-2"><Button class={settingsAction} disabled={disabled() || st.iconWrite() !== null} onPress={() => { void changeImage('upload'); }}><Text class="text-foreground">{t('settings.projects.page.actions.uploadIcon')}</Text></Button><Button class={settingsAction} disabled={disabled() || st.iconWrite() !== null} onPress={() => { void changeImage('discover'); }}><Text class="text-foreground">{t('settings.projects.page.actions.discoverFavicon')}</Text></Button></View></If>
        <If when={iconNotFound()}><Text class="text-sm text-muted-foreground">{t('settings.projects.page.toast.iconNotFound')}</Text></If>
        <If when={!!st.currentImage()}><Button class={settingsAction} disabled={disabled() || st.iconWrite() !== null} onPress={() => { void changeImage('remove'); }}><Text class="text-foreground">{t('settings.projects.page.actions.removeProjectIcon')}</Text></Button></If>
        <SettingsRow label={t('projectEditDialog.field.iconBackground')} separated><SettingsTextInput accessibilityLabel={t('projectEditDialog.field.iconBackgroundAria')} value={st.iconBackground() ?? ''} disabled={disabled()} onChange={v => setSt('iconBackground', v)} /></SettingsRow>
      </SettingsGroup>}><ProjectWorkspaceFields paths={st.paths()} disabled={disabled()} onDirectory={openDirectory} onRemove={p => setSt('paths', st.paths().filter(v => v !== p))} onPrimary={p => setSt('paths', [p, ...st.paths().filter(v => v !== p)])} /></If>
    </Scroll>
    <NativeToast testID="remote-project-edit-error" active={op.current()} message={st.error() ? { kind: 'error', title: st.error() } : null} />
    <View class="shrink-0 border-t border-border/50 px-4 pt-3 gap-2" style={{ paddingBottom: 12 + (keyboardFrame().height > 0 ? 0 : safeArea().bottom) }}><View class="flex-row justify-end gap-2">
      <If when={editingPaths}><Button testID="remote-project-edit-cancel" class="min-h-11 px-4 items-center justify-center rounded-xl active:bg-accent disabled:opacity-40" disabled={disabled()} onPress={props.onClose}><Text class="text-foreground">{t('projectEditDialog.actions.cancel')}</Text></Button></If>
      <Button testID="remote-project-edit-save" class={settingsAction} disabled={!canSave()} onPress={() => { void save(); }}><Text class="text-foreground">{t('projectEditDialog.actions.save')}</Text></Button>
    </View></View>
  </NativeSheet>;
}

function RemoteWorktreeSheet(props: { list: RemoteList; draft: RemoteProjectDraftTarget; onClose: () => void; onCreated: (path: string) => void }) {
  const { remote, directory } = props.draft, op = props.list.capture(remote), trees = signal<Array<{ name: string; branch: string }> | undefined>(undefined), error = signal('');
  const form = createWorktreeForm({ directory, hostKey: JSON.stringify([app.connection()?.id, app.connection()?.authorizationID, remote.hubId, remote.hostId, remote.instanceId]), active: op.current, current: op.current, capture: () => op, worktrees: trees });
  void op.request(`/api/git/worktrees?${query(directory)}`).then(v => { if (Array.isArray(v) && op.current()) trees.set(v.map(i => ({ name: text(record(i).name), branch: text(record(i).branch) }))); }).catch(() => { if (op.current()) error.set(t('native.feedback.operation')); });
  const close = () => { if (!form.submitting()) props.onClose(); };
  return <NativeSheet open={op.current()} detents={[.85]} viewportDetents closeOnSwipe={!form.submitting()} onOpenChange={e => { if (!e.open) close(); }} popupClass="bg-background">
    <NativeWorktreeFields form={form} pending={form.submitting} error={error} title fieldClass="bg-secondary rounded-xl px-3 text-foreground" quietClass="min-h-10 rounded-xl items-center justify-center" actionClass="min-h-11 rounded-xl bg-secondary items-center justify-center" onClose={close} onSubmit={() => { void form.submit(() => requestWorktree(op, directory, { mode: form.mode(), branch: form.selectedBranch(), folder: form.selectedFolder(), startRef: form.source() })).then(p => { if (p && op.current()) props.onCreated(p); }); }} />
  </NativeSheet>;
}
