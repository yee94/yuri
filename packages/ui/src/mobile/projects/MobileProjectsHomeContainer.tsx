import * as React from 'react';
import type { Session } from '@/lib/opencode/v2-types';
import { useEvent } from '@reactuses/core';
import { useSessionFoldersStore } from '@/stores/useSessionFoldersStore';
import { buildSessionActivitySnapshot } from '@/components/session/sidebar/sessionSortableOrder';
import { PINNED_SESSION_ORDER_SCOPE, rankByManualOrder } from '@/components/session/sidebar/pinnedSessions';

import { Icon } from '@/components/icon/Icon';
import { NewWorktreeDialog } from '@/components/session/NewWorktreeDialog';
import { Input } from '@/components/ui/input';
import { MobileOverlayPanel } from '@/components/ui/MobileOverlayPanel';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui';
import { MobileDeleteWorktreeDialog } from '@/apps/MobileDeleteWorktreeDialog';
import { MobileProjectEditSurface } from '@/apps/MobileProjectEditSurface';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useI18n } from '@/lib/i18n';
import { deleteSessionsWithUndo, showArchivedSessionsUndoToast } from '@/lib/sessionMutationUndo';
import { useMobileSessionTreeStore } from '@/stores/useMobileSessionTreeStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useRemoteProjectNavigation } from '@/components/session/sidebar/hooks/useRemoteProjectNavigation';
import { RemoteProjectSection } from '@/components/session/sidebar/RemoteProjectSection';
import type { PinnedItem } from '@/components/session/sidebar/SidebarPinnedSessions';
import { getSessionActivityUpdatedAt } from '@/lib/sessionActivity';
import { sortProjectEntries } from '@/lib/projectOrder';
import { useSessionDisplayStore } from '@/stores/useSessionDisplayStore';
import { parseRemoteProject } from '@/lib/remote-projects/types';
import { openRemoteProjectDraft } from '@/router/openRemoteProjectSession';
import { usePinnedSessionIds, useTogglePinnedSession } from '@/queries/sessionIndexPinQueries';
import { useSetSessionSettled } from '@/queries/sessionIndexSettleQueries';
import { SETTLED_SHELF_PAGE_SIZE, type SidebarView } from '@/components/session/sidebar/taskView';
import { refreshGlobalSessionsForDirectories, syncGlobalSessionsForDirectories } from '@/stores/useGlobalSessionsStore';
import { prefetchSessionTranscript } from '@/sync/session-actions';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { isSessionSharingAvailable } from '@/sync/session-sharing-availability';
import { useLiveSessionStatus, useSessionActivity } from '@/sync/sync-context';
import { getSyncChildStores } from '@/sync/sync-refs';
import { getSessionActivityReader } from '@/sync/session-activity';
import { useSync } from '@/sync/use-sync';
import { normalizePath } from '@/lib/pathNormalization';
import type { WorktreeMetadata } from '@/types/worktree';

import { useMobileNavigationStore } from '../useMobileNavigationStore';
import { useSessionReadMenuAction } from '../useSessionReadMenuAction';

import {
  MobileProjectsHome,
  type MobileProjectHomeItem,
  type MobileProjectsHomeProps,
  type MobileSessionTreeNode,
  type MobileWorktreeGroup,
} from './MobileProjectsHome';
import {
  MobileRowActionsSheet,
  type MobileRowActionCallbacks,
  type MobileRowActionTarget,
} from './MobileRowActionsSheet';
import { useMobileTaskViewModel, type MobileTaskStatus } from './useMobileTaskViewModel';
import {
  getParentId,
  getSessionDirectory,
  isPaginationNodeId,
  parsePaginationNodeId,
  useMobileProjectsHomeModel,
  type ProjectMeta,
} from './useMobileProjectsHomeModel';
import {
  applyProjectGitProbeResult,
  type ActionTargetState,
} from './mobileProjectsHomeContainerState';

export type MobileProjectsHomeContainerProps = {
  homeView: SidebarView;
  onHomeViewChange: (view: SidebarView) => void;
  onOpenChat: (args: { sessionId: string; directory: string | null }) => void;
  onAddProject: () => void;
  /** Optional override for the header new-session button; defaults to opening
      a plain new-session draft without navigation. */
  onNewSession?: () => void;
  onScanQr?: () => void;
  onSwitchInstance?: MobileProjectsHomeProps['onSwitchInstance'];
  onRemoteDesktop?: MobileProjectsHomeProps['onRemoteDesktop'];
  instanceOptions?: MobileProjectsHomeProps['instanceOptions'];
  className?: string;
};

/**
 * Data + action container for the mobile Projects home.
 * Presentational classes stay in MobileProjectsHome; this only maps stores and callbacks.
 */
export function MobileProjectsHomeContainer({
  homeView,
  onHomeViewChange,
  onOpenChat,
  onAddProject,
  onNewSession,
  onScanQr,
  onSwitchInstance,
  onRemoteDesktop,
  instanceOptions,
  className,
}: MobileProjectsHomeContainerProps) {
  const { t } = useI18n();
  const { git } = useRuntimeAPIs();
  const sharingAvailable = isSessionSharingAvailable();
  const model = useMobileProjectsHomeModel();
  const [remoteActivityItems, setRemoteActivityItems] = React.useState<Map<string, PinnedItem[]>>(() => new Map());
  const [remoteTaskItems, setRemoteTaskItems] = React.useState<Map<string, PinnedItem[]>>(() => new Map());
  const handleRemoteTaskItems = useEvent((projectId: string, items: PinnedItem[]) => {
    setRemoteTaskItems((previous) => {
      if (!items.length && !previous.has(projectId)) return previous;
      const next = new Map(previous);
      if (items.length) next.set(projectId, items); else next.delete(projectId);
      return next;
    });
  });
  const handleRemoteActivityItems = useEvent((projectId: string, items: PinnedItem[]) => {
    setRemoteActivityItems((previous) => {
      if (!items.length && !previous.has(projectId)) return previous;
      const next = new Map(previous);
      if (items.length) next.set(projectId, items); else next.delete(projectId);
      return next;
    });
  });
  const handleReorderSessions = useEvent((scope: string, ids: string[], activeId: string, overId: string) => {
    const store = useSessionFoldersStore.getState();
    const scopeKey = scope === PINNED_SESSION_ORDER_SCOPE ? scope : normalizePath(scope);
    if (!scopeKey) return;
    if (scopeKey !== PINNED_SESSION_ORDER_SCOPE
      && store.getSessionFolderId(scopeKey, activeId) !== store.getSessionFolderId(scopeKey, overId)) return;
    const activity = scopeKey === PINNED_SESSION_ORDER_SCOPE ? {} : buildSessionActivitySnapshot(
      model.allSessions.filter((session) => getSessionDirectory(session) === scopeKey),
    );
    void store.reorderSessions(scopeKey, ids, activeId, overId, activity)
      .catch(() => toast.error(t('sessions.order.saveFailed')));
  });

  const setProjectExpanded = useMobileSessionTreeStore((state) => state.setProjectExpanded);
  const setWorktreeExpanded = useMobileSessionTreeStore((state) => state.setWorktreeExpanded);
  const togglePinnedSession = useTogglePinnedSession();
  const setSessionSettled = useSetSessionSettled();
  const [taskStatus, setTaskStatus] = React.useState<MobileTaskStatus>('active');
  const [settledLimit, setSettledLimit] = React.useState(SETTLED_SHELF_PAGE_SIZE);
  const handleTaskStatusChange = useEvent((status: MobileTaskStatus) => {
    setTaskStatus(status);
    setSettledLimit(SETTLED_SHELF_PAGE_SIZE);
  });
  const handleShowMoreSettled = useEvent(() => setSettledLimit((limit) => limit + SETTLED_SHELF_PAGE_SIZE));
  const handleRestoreTask = useEvent((sessionId: string) => {
    setSessionSettled(sessionId, false);
  });
  const pinnedSessionIds = usePinnedSessionIds();
  const archiveSessions = useSessionUIStore((state) => state.archiveSessions);
  const updateSessionTitle = useSessionUIStore((state) => state.updateSessionTitle);
  const requestSessionSmartTitle = useSessionUIStore((state) => state.requestSessionSmartTitle);
  const shareSession = useSessionUIStore((state) => state.shareSession);
  const unshareSession = useSessionUIStore((state) => state.unshareSession);
  const openNewSessionDraft = useSessionUIStore((state) => state.openNewSessionDraft);
  const openDraft = useMobileNavigationStore((state) => state.openDraft);
  const openSession = useMobileNavigationStore((state) => state.openSession);
  const projects = useProjectsStore((state) => state.projects);
  const projectSortOrder = useSessionDisplayStore((state) => state.projectSortOrder);
  const remoteNavigation = useRemoteProjectNavigation();
  const remoteProjects = React.useMemo(() => projects.filter((project) => project.hostId).map(parseRemoteProject), [projects]);
  const remoteTasks = React.useMemo(() => remoteProjects.flatMap((project) => remoteTaskItems.get(project.id) ?? []), [remoteProjects, remoteTaskItems]);
  const taskModel = useMobileTaskViewModel(model, { enabled: homeView === 'tasks', status: taskStatus, settledLimit, remoteTasks });
  const remoteTopItems = React.useMemo(() => remoteProjects.flatMap((project) => remoteActivityItems.get(project.id) ?? []).map((item) => ({
    pinned: Boolean(item.pinned), time: getSessionActivityUpdatedAt(item.node.session),
    session: { id: item.identity!, title: item.node.session.title || '', content: item.content },
  })), [remoteProjects, remoteActivityItems]);
  const pinnedOrder = useSessionFoldersStore((state) => state.sessionOrderByScope[PINNED_SESSION_ORDER_SCOPE]);
  const pinnedSessions = React.useMemo(() => rankByManualOrder(
    [...model.pinnedSessions, ...remoteTopItems.filter((entry) => entry.pinned).map((entry) => entry.session)], (session) => session.id, pinnedOrder),
  [model.pinnedSessions, remoteTopItems, pinnedOrder]);
  const inProgressSessions = React.useMemo(() => [
    ...model.inProgressSessions.map((session) => ({ session, time: model.sessionById.get(session.id) ? getSessionActivityUpdatedAt(model.sessionById.get(session.id)!) : 0 })),
    ...remoteTopItems.filter((entry) => !entry.pinned),
  ].sort((a, b) => b.time - a.time).map((entry) => entry.session), [model.inProgressSessions, model.sessionById, remoteTopItems]);
  const setActiveProjectIdOnly = useProjectsStore((state) => state.setActiveProjectIdOnly);
  const removeProject = useProjectsStore((state) => state.removeProject);
  const sync = useSync();

  const [actionTarget, setActionTarget] = React.useState<ActionTargetState | null>(null);
  const [actionsOpen, setActionsOpen] = React.useState(false);
  const [catalogRetrying, setCatalogRetrying] = React.useState(false);
  const handleRetryCatalog = useEvent(async () => {
    if (catalogRetrying) return;
    const generation = getRuntimeGeneration();
    setCatalogRetrying(true);
    try { await useGlobalSessionsStore.getState().refreshSessionIndex(); }
    catch { if (generation === getRuntimeGeneration()) toast.error(t('mobile.sessions.catalogPartial')); }
    finally { setCatalogRetrying(false); }
  });
  const [editingProjectId, setEditingProjectId] = React.useState<string | null>(null);
  const [closingProject, setClosingProject] = React.useState<ProjectMeta | null>(null);
  const [renamingSession, setRenamingSession] = React.useState<Session | null>(null);
  const [renameDraft, setRenameDraft] = React.useState('');
  const [smartTitleRequesting, setSmartTitleRequesting] = React.useState(false);
  const [newWorktreeDialogOpen, setNewWorktreeDialogOpen] = React.useState(false);
  const [worktreeDialogProjectId, setWorktreeDialogProjectId] = React.useState<string | null>(null);
  const [worktreeToDelete, setWorktreeToDelete] = React.useState<{
    project: ProjectMeta;
    worktree: WorktreeMetadata;
  } | null>(null);
  const [refreshingSessionId, setRefreshingSessionId] = React.useState<string | null>(null);
  const actionSessionId = actionTarget?.kind === 'session' ? actionTarget.session.id : '';
  const actionSessionStatus = useLiveSessionStatus(actionSessionId);
  const isActionSessionBusy = actionSessionStatus?.type === 'busy' || actionSessionStatus?.type === 'retry';
  const isActionSessionRunning = useSessionActivity(actionSessionId);
  const actionSessionDirectory = actionTarget?.kind === 'session'
    ? getSessionDirectory(actionTarget.session)
    : '';
  const { unread: actionSessionUnread, onToggleRead } = useSessionReadMenuAction(
    actionTarget?.kind === 'session' ? actionTarget.session : null,
    actionSessionDirectory,
    isActionSessionRunning,
  );
  const isActionTranscriptRefreshing = Boolean(actionSessionId) && refreshingSessionId === actionSessionId;
  const refreshTranscriptDisabled = !actionSessionDirectory || isActionTranscriptRefreshing || isActionSessionBusy;

  const collectSessionTreeIds = useEvent((sessionId: string): string[] => {
    const childrenByParent = new Map<string, string[]>();
    for (const candidate of model.allSessions) {
      const parentId = getParentId(candidate);
      if (!parentId) continue;
      const childIds = childrenByParent.get(parentId) ?? [];
      childIds.push(candidate.id);
      childrenByParent.set(parentId, childIds);
    }
    const collected: string[] = [];
    const visited = new Set<string>();
    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      collected.push(id);
      for (const childId of childrenByParent.get(id) ?? []) visit(childId);
    };
    visit(sessionId);
    return collected;
  });

  const closeActions = useEvent(() => {
    setActionsOpen(false);
    setActionTarget(null);
  });

  const handleSelectSession = useEvent((session: MobileSessionTreeNode) => {
    if (isPaginationNodeId(session.id)) {
      const parsed = parsePaginationNodeId(session.id);
      if (!parsed) return;
      if (parsed.kind === 'more') {
        model.showMoreBucketSessions(parsed.projectId, parsed.bucketKey);
      } else {
        model.resetBucketVisibleCount(parsed.projectId, parsed.bucketKey);
      }
      return;
    }
    const raw = model.sessionById.get(session.id);
    const directory = raw ? getSessionDirectory(raw) || null : null;
    onOpenChat({ sessionId: session.id, directory });
  });

  // Finger-down warm-up for cold sessions. The short hold lets a scroll (which
  // ends in pointercancel) cancel it, so only presses that stay put prefetch.
  const prefetchTimerRef = React.useRef<number | null>(null);
  const cancelPrefetch = useEvent(() => {
    if (prefetchTimerRef.current === null) return;
    window.clearTimeout(prefetchTimerRef.current);
    prefetchTimerRef.current = null;
  });
  const handleRowPointerDown = useEvent((event: React.PointerEvent<HTMLElement>) => {
    cancelPrefetch();
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
    const element = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-mobile-session-id]');
    const sessionId = element?.dataset.mobileSessionId;
    const raw = sessionId ? model.sessionById.get(sessionId) : undefined;
    if (!sessionId || !raw || isPaginationNodeId(sessionId)) return;
    const directory = getSessionDirectory(raw) || null;
    prefetchTimerRef.current = window.setTimeout(() => {
      prefetchTimerRef.current = null;
      prefetchSessionTranscript(sessionId, directory);
    }, 60);
  });
  React.useEffect(() => cancelPrefetch, [cancelPrefetch]);

  const handleSelectTask = useEvent((sessionId: string) => {
    handleSelectSession({ id: sessionId, title: '' });
  });

  const handlePinSession = useEvent((session: MobileSessionTreeNode) => {
    if (isPaginationNodeId(session.id)) return;
    togglePinnedSession(session.id);
  });

  const handleArchiveSession = useEvent(async (session: MobileSessionTreeNode) => {
    if (isPaginationNodeId(session.id)) return;
    if (getSessionActivityReader(getSyncChildStores()).read().has(session.id)) return;
    if (homeView === 'tasks') {
      const wasPinned = pinnedSessionIds.has(session.id);
      if (wasPinned) togglePinnedSession(session.id);
      setSessionSettled(session.id, true);
      toast.success(t('sessions.sidebar.session.archive.success'), {
        action: {
          label: t('sessions.sidebar.undo'),
          onClick: () => {
            setSessionSettled(session.id, false);
            if (wasPinned) togglePinnedSession(session.id);
          },
        },
      });
      return;
    }
    const ids = collectSessionTreeIds(session.id);
    const { archivedIds, failedIds } = await archiveSessions(ids);
    if (archivedIds.length > 0) {
      showArchivedSessionsUndoToast({
        sessionIds: archivedIds,
        message: archivedIds.length === 1
          ? t('sessions.sidebar.session.archive.success')
          : t('sessions.sidebar.bulkActions.archivedPlural', { count: archivedIds.length }),
        undoLabel: t('sessions.sidebar.undo'),
        settingsLabel: t('settings.yuri.archivedSessions.actions.view'),
        undoFailedMessage: archivedIds.length === 1
          ? t('sessions.sidebar.session.archive.undoFailed')
          : t('sessions.sidebar.bulkActions.archiveUndoFailed', { count: archivedIds.length }),
      });
    }
    if (failedIds.length > 0) {
      toast.error(failedIds.length === 1
        ? t('sessions.sidebar.bulkActions.failedArchiveSingle', { count: failedIds.length })
        : t('sessions.sidebar.bulkActions.failedArchivePlural', { count: failedIds.length }));
    }
  });

  const handleRefreshTranscript = useEvent(() => {
    if (!actionTarget || actionTarget.kind !== 'session') return;
    const session = actionTarget.session;
    const directory = getSessionDirectory(session);
    const statusType = actionSessionStatus?.type ?? 'idle';
    if (!directory || refreshingSessionId === session.id || statusType === 'busy' || statusType === 'retry') {
      return;
    }
    setRefreshingSessionId(session.id);
    void (async () => {
      try {
        await sync.refreshSessionTranscript(session.id, { directory });
        toast.success(t('sessions.sidebar.session.menu.refreshTranscriptSuccess'));
      } catch {
        toast.error(t('sessions.sidebar.session.menu.refreshTranscriptFailed'));
      } finally {
        setRefreshingSessionId((current) => (current === session.id ? null : current));
      }
    })();
  });

  const handleOpenSessionActions = useEvent((session: MobileSessionTreeNode) => {
    if (isPaginationNodeId(session.id)) return;
    const raw = model.sessionById.get(session.id);
    if (!raw) return;
    setActionTarget({ kind: 'session', session: raw });
    setActionsOpen(true);
  });

  const handleOpenTaskActions = useEvent((sessionId: string) => {
    handleOpenSessionActions({ id: sessionId, title: '' });
  });

  const handleToggleProject = useEvent((project: MobileProjectHomeItem) => {
    setProjectExpanded(project.id, !project.expanded);
  });

  const handleToggleWorktree = useEvent((
    project: MobileProjectHomeItem,
    worktree: MobileWorktreeGroup,
  ) => {
    setWorktreeExpanded(`${project.id}::${worktree.id}`, !worktree.expanded);
  });

  const startSessionDraftForDirectory = useEvent((project: ProjectMeta, directory: string) => {
    setActiveProjectIdOnly(project.id);
    openDraft({
      selectedProjectId: project.id,
      directoryOverride: directory,
      preserveDirectoryOverride: true,
    });
  });

  const handleNewSession = useEvent(() => {
    const project = useProjectsStore.getState().getActiveProject();
    if (project?.hostId) {
      void openRemoteProjectDraft(parseRemoteProject(project), true).catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
      return;
    }
    if (onNewSession) {
      onNewSession();
      return;
    }
    openNewSessionDraft();
  });

  const handleOpenProjectActions = useEvent((project: MobileProjectHomeItem) => {
    const meta = model.projectMetaById.get(project.id);
    if (!meta) return;
    setActionTarget({ kind: 'project', project: meta, isGitRepository: false });
    setActionsOpen(true);
    void git.checkIsGitRepository(meta.path)
      .then((isGitRepository) => {
        setActionTarget((current) => applyProjectGitProbeResult(current, meta.id, isGitRepository));
      })
      .catch(() => {
        setActionTarget((current) => applyProjectGitProbeResult(current, meta.id, false));
      });
  });

  const resolveWorktreeMetadata = useEvent((
    project: ProjectMeta,
    worktreePath: string,
  ): WorktreeMetadata | null => {
    const normalized = normalizePath(worktreePath);
    if (!normalized) return null;
    const fromProject = project.worktrees.find(
      (entry) => normalizePath(entry.path) === normalized,
    );
    if (fromProject) return fromProject;
    const catalog = useSessionUIStore.getState().availableWorktreesByProject.get(project.path) ?? [];
    return catalog.find((entry) => normalizePath(entry.path) === normalized) ?? null;
  });

  const handleNewWorktreeSession = useEvent((
    project: MobileProjectHomeItem,
    worktree: MobileWorktreeGroup,
  ) => {
    const meta = model.projectMetaById.get(project.id);
    if (!meta) return;
    startSessionDraftForDirectory(meta, worktree.path);
  });

  const handleOpenWorktreeActions = useEvent((
    project: MobileProjectHomeItem,
    worktree: MobileWorktreeGroup,
  ) => {
    const meta = model.projectMetaById.get(project.id);
    if (!meta) return;
    setActionTarget({
      kind: 'worktree',
      project: meta,
      worktreePath: worktree.path,
      worktreeName: worktree.name,
    });
    setActionsOpen(true);
  });

  const handleDeleteWorktree = useEvent((
    project: MobileProjectHomeItem,
    worktree: MobileWorktreeGroup,
  ) => {
    const meta = model.projectMetaById.get(project.id);
    if (!meta) return;
    const metadata = resolveWorktreeMetadata(meta, worktree.path);
    if (!metadata) {
      toast.error(t('sessions.sidebar.sessionDialogs.worktree.errorRemoveTitle'), {
        description: t('sessions.sidebar.dialogs.deleteResult.tryAgain'),
      });
      return;
    }
    setWorktreeToDelete({ project: meta, worktree: metadata });
  });

  const handleNewWorktree = useEvent((projectId: string) => {
    setWorktreeDialogProjectId(projectId);
    setActiveProjectIdOnly(projectId);
    setNewWorktreeDialogOpen(true);
  });

  const handleSyncProjectSessions = useEvent((project: ProjectMeta) => {
    void (async () => {
      const directories = new Set<string>([project.path]);
      const knownWorktrees = useSessionUIStore.getState().availableWorktreesByProject.get(project.path) ?? project.worktrees;
      for (const worktree of knownWorktrees) {
        const dir = normalizePath(worktree.path);
        if (dir) directories.add(dir);
      }
      for (const session of model.ownership.sessionsByProject.get(project.id) ?? []) {
        const dir = normalizePath((session as { directory?: string | null }).directory ?? null);
        if (dir) directories.add(dir);
      }
      await syncGlobalSessionsForDirectories(
        [...directories],
        model.allSessions,
      );
    })();
  });

  // Background→foreground: the event stream may have missed session-index tips
  // while the app was suspended, so pull authoritative snapshots for every local
  // project root and its worktrees. Failures keep the previous list.
  const handleSystemResume = useEvent(() => {
    const worktreeCatalog = useSessionUIStore.getState().availableWorktreesByProject;
    const directories = new Set<string>();
    for (const project of useProjectsStore.getState().projects) {
      if (project.hostId) continue;
      const root = normalizePath(project.path);
      if (!root) continue;
      directories.add(root);
      const worktrees = worktreeCatalog.get(project.path) ?? [];
      for (const worktree of worktrees) {
        const directory = normalizePath(worktree.path);
        if (directory) directories.add(directory);
      }
    }
    if (directories.size === 0) return;
    void refreshGlobalSessionsForDirectories(directories, model.allSessions).catch(() => undefined);
  });

  React.useEffect(() => {
    window.addEventListener('yuri:system-resume', handleSystemResume);
    return () => window.removeEventListener('yuri:system-resume', handleSystemResume);
  }, [handleSystemResume]);

  const handleWorktreeCreated = useEvent((worktreePath: string, options?: { sessionId?: string }) => {
    const projectId = worktreeDialogProjectId;
    setNewWorktreeDialogOpen(false);
    setWorktreeDialogProjectId(null);
    if (options?.sessionId) {
      openSession({ sessionId: options.sessionId, directory: worktreePath });
      return;
    }
    openDraft({
      selectedProjectId: projectId,
      directoryOverride: worktreePath,
      preserveDirectoryOverride: true,
    });
  });

  const handleShareFromMenu = useEvent(async (session: Session) => {
    try {
      const result = await shareSession(session.id);
      if (!result?.share?.url) {
        toast.error(t('sessions.sidebar.session.share.error'));
        return;
      }
      toast.success(t('sessions.sidebar.session.share.successTitle'), {
        description: t('sessions.sidebar.session.share.successDescription'),
      });
    } catch {
      toast.error(t('sessions.sidebar.session.share.error'));
    }
  });

  const handleCopyShareUrl = useEvent(async (url: string) => {
    const result = await copyTextToClipboard(url);
    if (result.ok) {
      toast.success(t('sessions.sidebar.session.menu.copied'));
      return;
    }
    toast.error(t('sessions.sidebar.session.share.copyUrlError'));
  });

  const handleUnshareFromMenu = useEvent(async (sessionId: string) => {
    try {
      const result = await unshareSession(sessionId);
      if (result) {
        toast.success(t('sessions.sidebar.session.unshare.success'));
        return;
      }
      toast.error(t('sessions.sidebar.session.unshare.error'));
    } catch {
      toast.error(t('sessions.sidebar.session.unshare.error'));
    }
  });

  const handleHardDeleteSession = useEvent((session: Session) => {
    const ids = collectSessionTreeIds(session.id);
    deleteSessionsWithUndo({
      sessionIds: ids,
      message: ids.length === 1
        ? t('sessions.sidebar.session.delete.success')
        : t('sessions.sidebar.bulkActions.deletedPlural', { count: ids.length }),
      undoLabel: t('sessions.sidebar.undo'),
      commitFailedMessage: t('sessions.sidebar.session.delete.error'),
    });
  });

  const handleSaveSessionRename = useEvent(async () => {
    if (!renamingSession) return;
    const title = renameDraft.trim();
    if (!title) return;
    try {
      await updateSessionTitle(renamingSession.id, title);
      setRenamingSession(null);
      setRenameDraft('');
    } catch {
      toast.error(t('sessions.sidebar.session.menu.rename'), {
        description: t('sessions.sidebar.dialogs.deleteResult.tryAgain'),
      });
    }
  });

  // Smart title only queues the server-side refresh (metadata.requestedAt).
  // Close immediately after submit — do not wait for generation to finish.
  const handleRequestSmartTitle = useEvent(async () => {
    if (!renamingSession || smartTitleRequesting) return;
    const sessionId = renamingSession.id;
    setRenamingSession(null);
    setRenameDraft('');
    setSmartTitleRequesting(true);
    try {
      await requestSessionSmartTitle(sessionId);
    } catch {
      toast.error(t('sessions.sidebar.session.rename.smartTitle'), {
        description: t('sessions.sidebar.dialogs.deleteResult.tryAgain'),
      });
    } finally {
      setSmartTitleRequesting(false);
    }
  });

  const sheetTarget: MobileRowActionTarget | null = React.useMemo(() => {
    if (!actionTarget) return null;
    if (actionTarget.kind === 'session') {
      return {
        kind: 'session',
        title: actionTarget.session.title?.trim() || t('mobile.sessions.untitled'),
        pinned: pinnedSessionIds.has(actionTarget.session.id),
        shared: Boolean(actionTarget.session.share?.url),
        unread: actionSessionUnread,
      };
    }
    if (actionTarget.kind === 'project') {
      return {
        kind: 'project',
        title: actionTarget.project.label,
        gitRepository: actionTarget.isGitRepository,
      };
    }
    return {
      kind: 'worktree',
      title: actionTarget.worktreeName,
    };
  }, [actionTarget, actionSessionUnread, pinnedSessionIds, t]);

  const sheetActions: MobileRowActionCallbacks = React.useMemo(() => {
    if (!actionTarget) return {};
    if (actionTarget.kind === 'session') {
      const session = actionTarget.session;
      return {
        onRename: () => {
          setRenameDraft(session.title?.trim() || t('mobile.sessions.untitled'));
          setRenamingSession(session);
        },
        onTogglePin: () => togglePinnedSession(session.id),
        onToggleRead,
        onShare: sharingAvailable && !session.share?.url
          ? () => {
              void handleShareFromMenu(session);
            }
          : undefined,
        onCopyLink: sharingAvailable && session.share?.url
          ? () => {
              void handleCopyShareUrl(session.share!.url!);
            }
          : undefined,
        onUnshare: sharingAvailable && session.share?.url
          ? () => {
              void handleUnshareFromMenu(session.id);
            }
          : undefined,
        onRefreshTranscript: handleRefreshTranscript,
        onArchive: isActionSessionRunning ? undefined : () => {
          void handleArchiveSession({
            id: session.id,
            title: session.title?.trim() || t('mobile.sessions.untitled'),
          });
        },
        onDelete: () => handleHardDeleteSession(session),
      };
    }
    if (actionTarget.kind === 'project') {
      const project = actionTarget.project;
      return {
        onNewSession: () => startSessionDraftForDirectory(project, project.path),
        onNewWorktree: () => handleNewWorktree(project.id),
        onSyncSessions: () => handleSyncProjectSessions(project),
        onEditProject: () => setEditingProjectId(project.id),
        onCloseProject: () => setClosingProject(project),
      };
    }
    const { project, worktreePath } = actionTarget;
    return {
      onNewSession: () => startSessionDraftForDirectory(project, worktreePath),
      onDeleteWorktree: () => {
        const metadata = resolveWorktreeMetadata(project, worktreePath);
        if (!metadata) {
          toast.error(t('sessions.sidebar.sessionDialogs.worktree.errorRemoveTitle'), {
            description: t('sessions.sidebar.dialogs.deleteResult.tryAgain'),
          });
          return;
        }
        setWorktreeToDelete({ project, worktree: metadata });
      },
    };
  }, [
    actionTarget,
    handleArchiveSession,
    handleCopyShareUrl,
    handleHardDeleteSession,
    handleRefreshTranscript,
    handleNewWorktree,
    handleSyncProjectSessions,
    handleShareFromMenu,
    handleUnshareFromMenu,
    onToggleRead,
    isActionSessionRunning,
    resolveWorktreeMetadata,
    sharingAvailable,
    startSessionDraftForDirectory,
    t,
    togglePinnedSession,
  ]);

  const editingProject = React.useMemo(() => {
    if (!editingProjectId) return null;
    const entry = projects.find((project) => project.id === editingProjectId);
    const meta = model.projectMetaById.get(editingProjectId);
    if (!entry || !meta) return null;
    const isGitRepo = actionTarget?.kind === 'project' && actionTarget.project.id === editingProjectId
      ? actionTarget.isGitRepository
      : meta.worktrees.length > 0;
    return {
      id: entry.id,
      label: entry.label?.trim() || meta.label,
      path: normalizePath(entry.path) || meta.path,
      icon: entry.icon,
      color: entry.color,
      iconImage: entry.iconImage,
      iconBackground: entry.iconBackground,
      isGitRepo,
      worktrees: meta.worktrees,
    };
  }, [actionTarget, editingProjectId, model.projectMetaById, projects]);

  return (
    <>
      <div
        className="contents"
        onPointerDownCapture={handleRowPointerDown}
        onPointerMoveCapture={cancelPrefetch}
        onPointerCancelCapture={cancelPrefetch}
      >
      {homeView === 'tasks' && taskStatus !== 'archived' && remoteNavigation.registry ? remoteProjects.map((project) => (
        <RemoteProjectSection key={project.id} project={project} registry={remoteNavigation.registry!}
          mobile reorderEnabled={false} onTaskItems={handleRemoteTaskItems} />
      )) : null}
      <MobileProjectsHome
        remoteProjects={remoteProjects}
        hostRegistry={remoteNavigation.registry}
        projectOrderIds={sortProjectEntries(projects, projectSortOrder).map((project) => project.id)}
        renderRemoteProject={remoteNavigation.registry ? (project) => <RemoteProjectSection project={project} registry={remoteNavigation.registry!} mobile reorderEnabled={false} onActivityItems={handleRemoteActivityItems} /> : undefined}
        className={className}
        projects={model.projects}
        pinnedSessions={pinnedSessions}
        inProgressSessions={inProgressSessions}
        onAddProject={onAddProject}
        onNewSession={handleNewSession}
        onScanQr={onScanQr}
        onSwitchInstance={onSwitchInstance}
        instanceOptions={instanceOptions}
        onRemoteDesktop={onRemoteDesktop}
        onToggleProject={handleToggleProject}
        onOpenProjectActions={handleOpenProjectActions}
        onToggleWorktree={handleToggleWorktree}
        onNewWorktreeSession={handleNewWorktreeSession}
        onOpenWorktreeActions={handleOpenWorktreeActions}
        onDeleteWorktree={handleDeleteWorktree}
        onSelectSession={handleSelectSession}
        onPinSession={handlePinSession}
        onArchiveSession={(session) => {
          void handleArchiveSession(session);
        }}
        onOpenSessionActions={handleOpenSessionActions}
        onReorderSessions={handleReorderSessions}
        task={{
          view: homeView,
          onViewChange: onHomeViewChange,
          model: taskModel,
          status: taskStatus,
          onStatusChange: handleTaskStatusChange,
          onShowMoreSettled: handleShowMoreSettled,
          onSelectTask: handleSelectTask,
          onOpenTaskActions: handleOpenTaskActions,
          onRestoreTask: handleRestoreTask,
        }}
      />
      </div>

      <MobileRowActionsSheet
        open={actionsOpen}
        target={sheetTarget}
        actions={sheetActions}
        refreshTranscriptDisabled={refreshTranscriptDisabled}
        refreshTranscriptSpinning={isActionTranscriptRefreshing}
        onOpenChange={(open) => {
          if (!open) closeActions();
          else setActionsOpen(true);
        }}
      />

      <NewWorktreeDialog
        open={newWorktreeDialogOpen}
        projectId={worktreeDialogProjectId}
        onOpenChange={(value) => {
          setNewWorktreeDialogOpen(value);
          if (!value) setWorktreeDialogProjectId(null);
        }}
        onWorktreeCreated={handleWorktreeCreated}
      />

      {worktreeToDelete ? (
        <MobileDeleteWorktreeDialog
          open
          project={{ id: worktreeToDelete.project.id, path: worktreeToDelete.project.path }}
          worktree={worktreeToDelete.worktree}
          onClose={() => setWorktreeToDelete(null)}
        />
      ) : null}

      <MobileOverlayPanel
        open={Boolean(closingProject)}
        title={t('sessions.sidebar.project.actions.closeProject')}
        onClose={() => setClosingProject(null)}
        closeAriaLabel={t('mobile.surface.closeAria')}
        footer={
          <div className="flex gap-2">
            <Button
              type="button"
              variant="ghost"
              className="flex-1"
              onClick={() => setClosingProject(null)}
            >
              {t('sessions.sidebar.dialogs.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="flex-1"
              onClick={() => {
                if (!closingProject) return;
                const project = closingProject;
                setClosingProject(null);
                removeProject(project.id);
                toast.success(t('mobile.sessions.toast.projectRemoved', { label: project.label }));
              }}
            >
              {t('mobile.sessions.confirmRemoveProject')}
            </Button>
          </div>
        }
      >
        <p className="px-1 py-1 typography-ui-body text-foreground">
          {t('mobile.projects.closeConfirmMessage', { title: closingProject?.label ?? '' })}
        </p>
      </MobileOverlayPanel>

      <MobileOverlayPanel
        open={Boolean(renamingSession)}
        title={t('sessions.sidebar.session.menu.rename')}
        onClose={() => {
          if (smartTitleRequesting) return;
          setRenamingSession(null);
          setRenameDraft('');
        }}
        closeAriaLabel={t('mobile.surface.closeAria')}
        footer={
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              variant="default"
              className="flex-1"
              disabled={smartTitleRequesting}
              onClick={() => {
                setRenamingSession(null);
                setRenameDraft('');
              }}
            >
              {t('sessions.sidebar.dialogs.cancel')}
            </Button>
            <Button
              type="button"
              variant="default"
              className="flex-1"
              disabled={!renameDraft.trim() || smartTitleRequesting}
              onClick={() => void handleSaveSessionRename()}
            >
              {t('sessions.sidebar.session.rename.save')}
            </Button>
          </div>
        }
      >
        <form
          className="flex flex-col gap-3 px-1 py-1"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSaveSessionRename();
          }}
        >
          <Input
            value={renameDraft}
            onChange={(event) => setRenameDraft(event.target.value)}
            autoFocus
            className="h-12"
            disabled={smartTitleRequesting}
          />
          <Button
            type="button"
            variant="outline"
            className="w-full gap-2"
            disabled={smartTitleRequesting}
            onClick={() => void handleRequestSmartTitle()}
          >
            {smartTitleRequesting ? (
              <Icon name="loader-4" className="size-4 animate-spin" />
            ) : (
              <Icon name="ai-generate-2" className="size-4" />
            )}
            {t('sessions.sidebar.session.rename.smartTitle')}
          </Button>
        </form>
      </MobileOverlayPanel>

      <MobileProjectEditSurface
        open={editingProjectId !== null}
        project={editingProject}
        onClose={() => setEditingProjectId(null)}
      />
    </>
  );
}
