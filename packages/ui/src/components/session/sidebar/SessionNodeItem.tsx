import React from 'react';
import { useEvent, useTimeoutFn } from '@reactuses/core';
import type { Session } from '@/lib/opencode/v2-types';
import { isAntigravitySessionId } from '@/lib/antigravity/identity';
import { AntigravityMark } from '@/components/ui/AntigravityMark';
import { isSessionSharingAvailable } from '@/sync/session-sharing-availability';
import { ContextMenu } from '@base-ui/react/context-menu';
import { dropdownMenuItemClass, dropdownMenuPopupClass, dropdownMenuSeparatorClass, dropdownMenuSubTriggerClass } from '@/components/ui/dropdown-menu.styles';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn, isMacOS } from '@/lib/utils';
import { canUseElectronDesktopIPC, invokeDesktop, isVSCodeRuntime } from '@/lib/desktop';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Icon } from "@/components/icon/Icon";
import { formatSessionChangeCounts, readSessionChangeSummary } from '@/lib/sessionChangeSummary';
import { formatWorktreeFooterLabel } from '@/lib/worktrees/sessionWorktreeMetadata';
import { buildExportFilename, downloadAsMarkdown, formatSessionAsMarkdown, getExportRevealLabelKey, revealExportedMarkdown, saveAsMarkdownDesktop } from '@/lib/exportSession';
import type { ChildSessionExport } from '@/lib/exportSession';
import {
  buildSessionMessageRecordsSnapshotFromSource,
  useDirectoryStore,
  useSessionActivity,
  useSessionPermissions,
  useSessionQuestions,
} from '@/sync/sync-context';
import {
  getTranscriptRepository,
  resolveTranscriptRepositoryForStore,
  transcriptScope,
} from '@/sync/transcript-repository-runtime';
import { messagesFromTranscriptData } from '@/sync/transcript-repository-observers';
import { useSync } from '@/sync/use-sync';
import { useViewportStore, viewportSessionKey } from '@/sync/viewport-store';
import { DraggableSessionRow } from './sessionFolderDnd';
import { SessionRowContextMenuRoot, sessionRowContextMenuTriggerProps, type ContextMenuAnchor } from './sessionRowContextMenu';
import { SessionRowLayout, SessionRowContent, SessionRowTitle, SessionRowActions } from './SessionRowLayout';
import { TaskProjectBadge, TaskRunningStatus, TaskUnreadDot, type TaskProjectMark } from './TaskCardParts';
import { SessionHoverDetails } from './SessionHoverDetails';
import { nodeContainsSessionId, resolvedSessionRenderKey } from './sessionNodeItemUtils';
import type { SessionNodeChildRenderExtras, SessionNodeRenderExtras } from './sessionNodeItemUtils';
import type { SessionNode } from './types';
import { formatSessionCompactDateLabel, formatSessionDateLabel, normalizePath, renderHighlightedText, SIDEBAR_ROW_ACTIVE_CLASS, SIDEBAR_ROW_HOVER_CLASS, getSidebarRowPaddingLeft } from './utils';
import { useSessionDisplayStore } from '@/stores/useSessionDisplayStore';
import { useGitBranchLabel } from '@/stores/useGitStore';
import { markSessionUnread, markSessionViewed, useSessionUnseenCount } from '@/sync/notification-store';
import { useSessionMultiSelectStore } from '@/stores/useSessionMultiSelectStore';
import { useI18n } from '@/lib/i18n';
import { useShiftKeyHeld } from '@/hooks/useShiftKeyHeld';
import { useDelayedModKeyHeld } from '@/hooks/useDelayedModKeyHeld';
import { getRuntimeBearerTokenSync } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { getSessionActivityUpdatedAt } from '@/lib/sessionActivity';
import { readSessionWorkspaceId } from '@/lib/workspacePaths';
import { requestSessionSmartTitle } from '@/sync/session-actions';
import { parseMultiRunSessionTitle } from '@/lib/multirun/title';
import { MultiRunFusionDialog } from '@/components/multirun/MultiRunFusionDialog';
import { FusionIcon } from '@/components/icons/FusionIcon';
import { SessionBusyIndicator } from '@/components/session/SessionBusyIndicator';
import { Kbd } from '@/components/ui/kbd';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { scrollFocusedSessionRowIntoView } from './scrollFocusedSessionRow';
import { notifySidebarVisualSelectionCommitted, useSidebarVisualSelectionStore } from './sidebarVisualSelection';
import { useSidebarShortcutNumber } from './sidebarShortcutNumbers';
import {
  getSessionFocusKey,
  isSessionFocusEqual,
  type SessionFocusIdentity,
} from '@/stores/useSessionFocusStore';

const collectNodeDescendantIds = (root: SessionNode): string[] => {
  const out: string[] = [];
  const walk = (n: SessionNode) => {
    n.children.forEach((child) => {
      out.push(child.session.id);
      walk(child);
    });
  };
  walk(root);
  return out;
};

type Folder = { id: string; name: string; sessionIds: string[] };

type SecondaryMeta = {
  projectLabel?: string | null;
  branchLabel?: string | null;
  /** Task-view card: adds a detail line (status word, project, branch, time) under the title. */
  card?: boolean;
  /** Task-view settled row: smaller, quieter single line with the time on the right. */
  slim?: boolean;
  /** Task-view card third line: git is still resolving, or the project is not a repo (shows the path). */
  branchState?: 'loading' | 'no-git' | null;
  pathLabel?: string | null;
  /** Card header identity (icon next to the project name). */
  project?: TaskProjectMark | null;
  /** When this client first saw the session running; drives "Running 3m". */
  runStartedAt?: number | null;
};

type Props = {
  node: SessionNode;
  depth?: number;
  groupDirectory?: string | null;
  projectId?: string | null;
  archivedBucket?: boolean;
  currentSessionId: string | null;
  pinnedSessionIds: ReadonlySet<string>;
  expandedParents: Set<string>;
  hasSessionSearchQuery: boolean;
  normalizedSessionSearchQuery: string;
  notifyOnSubtasks: boolean;
  editingId: string | null;
  setEditingId: (id: string | null) => void;
  editTitle: string;
  setEditTitle: (value: string) => void;
  handleSaveEdit: (titleOverride?: string) => void;
  handleCancelEdit: () => void;
  toggleParent: (expansionKey: string) => void;
  handleSessionSelect: (
    sessionId: string,
    sessionDirectory: string | null,
    projectId?: string | null,
    renderContext?: 'project' | 'pinned',
  ) => void;
  handleSessionDoubleClick: (sessionId: string, sessionTitle: string) => void;
  togglePinnedSession: (sessionId: string) => void;
  handleShareSession: (session: Session) => void;
  copiedSessionId: string | null;
  handleCopyShareUrl: (url: string, sessionId: string) => void;
  handleUnshareSession: (sessionId: string) => void;
  openSidebarMenuKey: string | null;
  setOpenSidebarMenuKey: (key: string | null) => void;
  renamingFolderId: string | null;
  getFoldersForScope: (scopeKey: string) => Folder[];
  getSessionFolderId: (scopeKey: string, sessionId: string) => string | null;
  removeSessionFromFolder: (scopeKey: string, sessionId: string) => void;
  addSessionToFolder: (scopeKey: string, folderId: string, sessionId: string) => void;
  createFolderAndStartRename: (scopeKey: string, parentId?: string | null) => { id: string } | null;
  handleDeleteSession: (session: Session, source?: { archivedBucket?: boolean; hardDelete?: boolean; skipConfirm?: boolean }) => void;
  mobileVariant: boolean;
  alwaysShowActions: boolean;
  renderSessionNode: (
    node: SessionNode,
    depth?: number,
    groupDirectory?: string | null,
    projectId?: string | null,
    archivedBucket?: boolean,
    secondaryMeta?: SecondaryMeta | null,
    renderContext?: 'project' | 'pinned',
    renderExtras?: SessionNodeRenderExtras,
  ) => React.ReactNode;
  secondaryMeta?: SecondaryMeta | null;
  renderContext?: 'project' | 'pinned';
  /**
   * Precomputed set of session IDs whose subtree contains the current
   * active session. Computed once per SessionGroupSection render (when
   * currentSessionId changes) instead of being recomputed in every row's
   * React.memo comparator.
   */
  subtreeContainsActive: Set<string>;
  /**
   * Precomputed set of session IDs whose subtree contains the session
   * currently being edited. Same rationale as subtreeContainsActive.
   */
  subtreeContainsEditing: Set<string>;
  /**
   * Precomputed session ID of the row whose sidebar menu is open, or null
   * if no menu is open. Only one row can have its menu open at a time.
   */
  menuOpenSessionId: string | null;
  /**
   * Precomputed structural key for this node. Encodes the IDs and child
   * counts of all descendants so a reference-only change to `node` (e.g.
   * a fresh tree rebuild) can be detected with a single string compare
   * instead of a recursive walk per row.
   */
  nodeStructureKey: string;
  /**
   * Resolves the per-row render extras for each child node. SessionGroupSection
   * walks the whole tree once to precompute the structure key for every
   * descendant; SessionNodeItem's recursive child render uses this lookup
   * to fetch the right key for each child it produces.
   */
  childRenderExtrasFor?: (child: SessionNode) => SessionNodeChildRenderExtras;
  /**
   * Batched index of live session objects keyed by id. The previous
   * implementation called `useSession(session.id)` per row, which used
   * `findLiveSession` to iterate every child-store on every SSE event.
   * With M visible rows that's M×child-stores per event; the batched
   * map turns it into a single Map.get per row. The parent falls back
   * to `useSession` only when this map returns undefined.
   */
  liveSessionById: Map<string, Session>;
  /** Task-view shelf membership. Settling never archives or unpins. */
  settledSessionIds?: ReadonlySet<string>;
  /** When provided, the row menu offers settle / move-back-to-active. */
  setSessionSettled?: (sessionId: string, nextSettled: boolean) => void;
};

/** Row action tip; renders the bare button until the row arms its tooltips. */
function RowActionTooltip({ enabled, label, children }: {
  enabled: boolean;
  label: string;
  children: React.ReactElement;
}): React.ReactNode {
  if (!enabled) return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top" sideOffset={4} className="rounded-md px-1.5 py-0.5 typography-micro">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

type QuickSessionActionProps = {
  tooltip: boolean;
  pinned: boolean;
  pinLabel: string;
  buttonSizeClass: string;
  iconSizeClass: string;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onMouseDown: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onPin: (event: React.MouseEvent<HTMLButtonElement>) => void;
};

// Pin-only quick action. Shift+delete lives on the archive button instead.
const QuickSessionAction = React.memo(function QuickSessionAction({
  tooltip,
  pinned,
  pinLabel,
  buttonSizeClass,
  iconSizeClass,
  onPointerDown,
  onMouseDown,
  onPin,
}: QuickSessionActionProps): React.ReactNode {
  // No per-tooltip Provider — inherit the sidebar TooltipProvider grouping
  // so adjacent row tips hand off instantly.
  return (
    <RowActionTooltip enabled={tooltip} label={pinLabel}>
        <button
          type="button"
          className={cn(
            'inline-flex items-center justify-center rounded-md hover:text-foreground hover:bg-[color-mix(in_srgb,var(--surface-foreground)_8%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 transition-none',
            pinned ? 'text-foreground' : 'text-muted-foreground',
            buttonSizeClass,
          )}
          aria-label={pinLabel}
          onPointerDown={onPointerDown}
          onMouseDown={onMouseDown}
          onClick={onPin}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Icon name={pinned ? 'pushpin-2-fill' : 'pushpin-2'} className={cn(iconSizeClass, !pinned && 'rotate-45')} />
        </button>
    </RowActionTooltip>
  );
});

type QuickArchiveActionProps = {
  tooltip: boolean;
  archiveLabel: string;
  deleteLabel: string;
  /** Archived bucket: only hard-delete is available. */
  deleteOnly?: boolean;
  restore?: boolean;
  buttonSizeClass: string;
  iconSizeClass: string;
  revealClassName?: string;
  onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onMouseDown: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onArchive: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onDelete: (event: React.MouseEvent<HTMLButtonElement>) => void;
};

// Default archives; hold Shift to hard-delete (same pattern as pin quick action).
const QuickArchiveAction = React.memo(function QuickArchiveAction({
  tooltip,
  archiveLabel,
  deleteLabel,
  deleteOnly = false,
  restore = false,
  buttonSizeClass,
  iconSizeClass,
  revealClassName,
  onPointerDown,
  onMouseDown,
  onArchive,
  onDelete,
}: QuickArchiveActionProps): React.ReactNode {
  const shiftHeld = useShiftKeyHeld();
  const showDelete = deleteOnly || shiftHeld;
  const label = showDelete ? deleteLabel : archiveLabel;

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (deleteOnly || shiftHeld || event.shiftKey) {
      onDelete(event);
      return;
    }
    onArchive(event);
  };

  return (
    <RowActionTooltip enabled={tooltip} label={label}>
        <button
          type="button"
          className={cn(
            'inline-flex items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 transition-none',
            showDelete
              ? 'text-destructive hover:text-destructive hover:bg-[color-mix(in_srgb,var(--status-error)_12%,transparent)]'
              : 'text-muted-foreground hover:text-foreground hover:bg-[color-mix(in_srgb,var(--surface-foreground)_8%,transparent)]',
            buttonSizeClass,
            revealClassName,
          )}
          aria-label={label}
          onPointerDown={onPointerDown}
          onMouseDown={onMouseDown}
          onClick={handleClick}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Icon name={showDelete ? 'delete-bin' : restore ? 'undo-2' : 'inbox-archive'} className={iconSizeClass} />
        </button>
    </RowActionTooltip>
  );
});

const SessionShortcutHint = React.memo(function SessionShortcutHint({
  number,
}: {
  number: number;
}): React.ReactNode {
  const visible = useDelayedModKeyHeld();
  if (!visible) return null;

  return (
    <Kbd
      data-sidebar-shortcut-number={number}
      variant="hint"
      aria-hidden="true"
    >
      {isMacOS() ? `⌘${number}` : `Ctrl+${number}`}
    </Kbd>
  );
});

function SessionNodeItemComponent(props: Props): React.ReactNode {
  const { t } = useI18n();
  const {
    node,
    depth = 0,
    groupDirectory,
    projectId,
    archivedBucket = false,
    pinnedSessionIds,
    expandedParents,
    hasSessionSearchQuery,
    normalizedSessionSearchQuery,
    editingId,
    setEditingId,
    editTitle,
    setEditTitle,
    handleSaveEdit,
    handleCancelEdit,
    toggleParent,
    handleSessionSelect,
    togglePinnedSession,
    handleShareSession,
    copiedSessionId,
    handleCopyShareUrl,
    handleUnshareSession,
    setOpenSidebarMenuKey,
    renamingFolderId,
    getFoldersForScope,
    getSessionFolderId,
    removeSessionFromFolder,
    addSessionToFolder,
    createFolderAndStartRename,
    handleDeleteSession,
    mobileVariant,
    alwaysShowActions,
    renderSessionNode,
    secondaryMeta,
    renderContext = 'project',
    subtreeContainsActive,
    subtreeContainsEditing,
    menuOpenSessionId,
    childRenderExtrasFor,
    liveSessionById,
    settledSessionIds,
    setSessionSettled,
  } = props;
  const hasSecondaryProjectLabel = Boolean(secondaryMeta?.projectLabel);

  const displayMode = useSessionDisplayStore((state) => state.displayMode);
  const isVSCode = React.useMemo(() => isVSCodeRuntime(), []);
  // VS Code always uses the minimal (single-line) layout: sessions are grouped
  // under workspace project headers, so the second metadata row (project/branch)
  // is redundant. The display-mode toggle is hidden there, so force it on.
  const isMinimalMode = displayMode === 'minimal' || isVSCode;
  const isElectron = React.useMemo(() => canUseElectronDesktopIPC(), []);
  const runtimeApis = React.useContext(RuntimeAPIContext);
  const revealOnHoverClass = isVSCode
    ? 'group-hover:opacity-100 group-hover:pointer-events-auto'
    : 'group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto';
  const showOpenInEditorAction = isVSCode;
  // Pinned-scope rows also host unlabeled in-progress sessions; only truly
  // pinned rows swap the quick action to unpin.
  const showQuickUnpinAction = renderContext === 'pinned' && pinnedSessionIds.has(node.session.id);
  const showQuickPinAction = !showQuickUnpinAction && !archivedBucket && !mobileVariant && !secondaryMeta?.slim;
  // Match typography-ui-label (~14px) so action icons align with the title text.
  const actionButtonSizeClass = 'h-5 w-5';
  const actionIconSizeClass = 'h-3.5 w-3.5';
  const hoverActionCount = (showQuickPinAction || showQuickUnpinAction ? 1 : 0)
    + (showOpenInEditorAction ? 1 : 0)
    + 1; // archive / delete
  const hoverActionPadClass = hoverActionCount >= 3
    ? 'group-hover:pr-18 group-focus-within:pr-18'
    : hoverActionCount >= 2
      ? 'group-hover:pr-12 group-focus-within:pr-12'
      : 'group-hover:pr-7 group-focus-within:pr-7';
  const revealPaddingClass = isMinimalMode
    ? (isVSCode
        // VS Code minimal rows reveal actions on hover. Open-in-editor is always
        // present in VS Code.
        ? hoverActionPadClass
        // Time lives in the hover card now — reserve space for pin + menu.
        : hoverActionPadClass)
    : hoverActionPadClass;
  const alwaysActionPaddingClass = hoverActionCount >= 2 ? 'pr-12' : 'pr-8';
  const actionPaddingClass = alwaysShowActions
    ? (isVSCode ? revealPaddingClass : alwaysActionPaddingClass)
    : revealPaddingClass;
  const suppressNextSelectRef = React.useRef(false);
  const mouseFocusedTitleRef = React.useRef(false);
  const [isTouchPressed, setIsTouchPressed] = React.useState(false);
  const editingIdRef = React.useRef(editingId);
  editingIdRef.current = editingId;
  const pendingRenameRef = React.useRef<{ id: string; title: string } | null>(null);
  const [renameDraft, setRenameDraft] = React.useState(editTitle);
  // Pinned and project rows share a session ID, but only the initiating row edits.
  const [ownsRename, setOwnsRename] = React.useState(editingId === node.session.id);
  const renameTargetRef = React.useRef<string | null>(null);
  const formRef = React.useRef<HTMLFormElement>(null);
  const renameInputRef = React.useRef<HTMLInputElement>(null);

  const session = node.session;
  const antigravity = isAntigravitySessionId(session.id);
  // Batched live-session lookup. `liveSessionById` is built once per
  // Sidebar render from the same `useAllLiveSessions` selector that
  // `useSession` would have iterated per child-store, so a Map.get
  // here is equivalent in observed state but O(1) per row instead of
  // O(child-stores). Falls back to the row session when the live map
  // hasn't seen this id yet (sub-render latency between when a session
  // is created and when the SSE-driven aggregate picks it up).
  const resolvedSession = liveSessionById.get(session.id) ?? session;
  const isAssistantSession = Boolean((resolvedSession as Session & { metadata?: { yuri?: { assistant?: unknown } } }).metadata?.yuri?.assistant);

  const checkoutDirectory = normalizePath(session.directory ?? null);
  const normalizedGroupDirectory = normalizePath(groupDirectory ?? null);
  const sessionDirectory = checkoutDirectory ?? normalizedGroupDirectory;
  const worktreePath = normalizePath(node.worktree?.path ?? null);
  const worktree = !checkoutDirectory || !worktreePath
    || checkoutDirectory === worktreePath || checkoutDirectory.startsWith(`${worktreePath}/`)
    ? node.worktree
    : null;
  const checkoutBranch = useGitBranchLabel(isVSCode ? null : (checkoutDirectory ?? worktreePath));
  const liveBranch = checkoutBranch === 'HEAD' ? null : checkoutBranch || null;
  const worktreeFooterLabel = checkoutBranch === 'HEAD'
    ? null
    : formatWorktreeFooterLabel(worktree, { liveBranch })
      ?? (checkoutDirectory !== normalizedGroupDirectory ? liveBranch : null);
  const secondaryBranchLabel = checkoutBranch === 'HEAD'
    ? null
    // The group's branch only describes sessions in the group's own checkout.
    : worktreeFooterLabel ?? liveBranch
      ?? (worktree === node.worktree && (worktree || !checkoutDirectory || checkoutDirectory === normalizedGroupDirectory)
        ? secondaryMeta?.branchLabel
        : null);
  // A sidebar row is a lightweight consumer. Creating/subscribing to the child
  // store lets routed live events update status and permissions, but must not
  // start the directory's full config/path/session bootstrap. The active chat
  // remains the authoritative consumer that opts into bootstrap.
  const directoryStore = useDirectoryStore(sessionDirectory ?? undefined, { bootstrap: false });
  const sync = useSync();

  const selectionModeEnabled = useSessionMultiSelectStore((state) => state.enabled);
  const isRowSelected = useSessionMultiSelectStore(
    React.useMemo(() => (state: { selectedIds: Set<string> }) => state.selectedIds.has(session.id), [session.id]),
  );
  const toggleRowSelected = useSessionMultiSelectStore((state) => state.toggleSelected);
  const setRowRange = useSessionMultiSelectStore((state) => state.setRange);

  const [exportDialogOpen, setExportDialogOpen] = React.useState(false);
  const [exportIncludeSubtasks, setExportIncludeSubtasks] = React.useState(true);
  const [isTranscriptRefreshing, setIsTranscriptRefreshing] = React.useState(false);
  const [isLoadingChildren, setIsLoadingChildren] = React.useState(false);

  const menuInstanceKey = `${renderContext}:${archivedBucket ? 'archived' : 'active'}:${session.id}`;
  const isZombie = useViewportStore(
    React.useMemo(
      () => (state: { sessionMemoryState: Map<string, { isZombie?: boolean } | undefined> }) =>
        Boolean(state.sessionMemoryState.get(viewportSessionKey(session.id))?.isZombie),
      [session.id],
    ),
  );
  const hasSessionActivity = useSessionActivity(session.id);
  const sessionPermissions = useSessionPermissions(
    session.id,
    sessionDirectory ?? undefined,
    { bootstrap: false },
  );
  // Same lightweight subscription as permissions: routed question events land
  // in the child store without bootstrapping the whole directory just because
  // this row rendered.
  const sessionQuestions = useSessionQuestions(
    session.id,
    sessionDirectory ?? undefined,
    { bootstrap: false },
  );
  const rowFocus = React.useMemo<SessionFocusIdentity>(() => ({
    scope: renderContext,
    sessionId: session.id,
    projectId: projectId ?? null,
  }), [projectId, renderContext, session.id]);
  const rowFocusKey = React.useMemo(() => getSessionFocusKey(rowFocus) ?? '', [rowFocus]);
  // Global Mod+1…9 slot for this exact visible Focus row.
  const shortcutNumber = useSidebarShortcutNumber(rowFocusKey);
  const rowElementRef = React.useRef<HTMLDivElement | null>(null);
  const isActive = useSidebarVisualSelectionStore(
    React.useMemo(() => (state: { focus: SessionFocusIdentity | null }) => isSessionFocusEqual(state.focus, rowFocus), [rowFocus]),
  );
  React.useLayoutEffect(() => {
    if (!isActive) {
      return;
    }
    const row = rowElementRef.current;
    if (row) {
      if (mobileVariant) {
        row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } else {
        scrollFocusedSessionRowIntoView(row);
      }
    }
    notifySidebarVisualSelectionCommitted(rowFocus);
  }, [isActive, mobileVariant, rowFocus]);
  const sessionTitle = resolvedSession.title || t('sessions.sidebar.session.untitled');
  const sessionChangeCounts = formatSessionChangeCounts(readSessionChangeSummary(resolvedSession));
  const titleRefreshMetadata = (resolvedSession as Session & {
    metadata?: {
      yuri?: {
        titleRefresh?: {
          isGenerating?: unknown;
          generationExpiresAt?: unknown;
          lastError?: unknown;
          failedAt?: unknown;
        };
      };
    };
  }).metadata?.yuri?.titleRefresh;
  const titleGenerationError = typeof titleRefreshMetadata?.lastError === 'string'
    ? titleRefreshMetadata.lastError
    : null;
  const titleGenerationFailedAt = typeof titleRefreshMetadata?.failedAt === 'number'
    ? titleRefreshMetadata.failedAt
    : null;
  React.useEffect(() => {
    if (!titleGenerationError || titleGenerationFailedAt === null) return;
    console.warn(`[session-title] generation failed for ${session.id}: ${titleGenerationError}`);
  }, [session.id, titleGenerationError, titleGenerationFailedAt]);
  const generationExpiresAt = typeof titleRefreshMetadata?.generationExpiresAt === 'number'
    && Number.isFinite(titleRefreshMetadata.generationExpiresAt) ? titleRefreshMetadata.generationExpiresAt : 0;
  const [expiredGeneration, setExpiredGeneration] = React.useState(0);
  const generationTimeout = React.useMemo(() => Math.max(0, generationExpiresAt - Date.now()), [generationExpiresAt]);
  const [, startGenerationTimeout, stopGenerationTimeout] = useTimeoutFn(
    () => setExpiredGeneration(generationExpiresAt), generationTimeout, { immediate: false },
  );
  const generationActive = titleRefreshMetadata?.isGenerating === true;
  React.useEffect(() => {
    if (generationActive && generationExpiresAt > Date.now()) startGenerationTimeout();
    return stopGenerationTimeout;
  }, [generationActive, generationExpiresAt, startGenerationTimeout, stopGenerationTimeout]);
  const hasChildren = node.children.length > 0
    || Boolean((resolvedSession as Session & { hasChildren?: boolean }).hasChildren
      ?? (session as Session & { hasChildren?: boolean }).hasChildren);
  const isPinnedSession = pinnedSessionIds.has(session.id);
  const isSettledSession = Boolean(settledSessionIds?.has(session.id));
  // Per-render-context expansion key matches the format of menuInstanceKey.
  const expansionKey = menuInstanceKey;
  const isExpanded = hasSessionSearchQuery ? true : expandedParents.has(expansionKey);
  const isSubtaskSession = Boolean((resolvedSession as Session & { parentID?: string | null }).parentID);
  const isPinnedContext = renderContext === 'pinned';
  const unseenCount = useSessionUnseenCount(session.id);
  const needsAttention = unseenCount > 0 && !isSubtaskSession;
  const sessionTimestamp = getSessionActivityUpdatedAt(resolvedSession) || Date.now();
  const sessionUpdatedLabel = formatSessionDateLabel(sessionTimestamp);
  const sessionCompactUpdatedLabel = formatSessionCompactDateLabel(sessionTimestamp);
  const [isContextMenuOpen, setIsContextMenuOpen] = React.useState(false);
  // The Base UI menu root mounts from a right-click or long press until its exit finishes;
  // one idle root per row was a large share of list mount cost.
  const [contextMenuAnchor, setContextMenuAnchor] = React.useState<ContextMenuAnchor | null>(null);
  // Action tips mount on the first row hover or title focus. Their Base UI roots cost more
  // than the rest of the actions, which stay hidden until then on pointer devices.
  const [actionTooltipsArmed, setActionTooltipsArmed] = React.useState(mobileVariant);
  const [hoverDetailsOpen, setHoverDetailsOpen] = React.useState(false);
  const isSessionMenuOpen = isContextMenuOpen;
  const isMultiRunLikeSession = React.useMemo(() => parseMultiRunSessionTitle(resolvedSession.title) !== null, [resolvedSession.title]);
  const [fusionDialogOpen, setFusionDialogOpen] = React.useState(false);

  const descendantCount = React.useMemo(() => collectNodeDescendantIds(node).length, [node]);

  const readSessionExportRecords = useEvent((sessionID: string) => {
    const directory = sessionDirectory ?? '';
    const repository = getTranscriptRepository()
      ?? resolveTranscriptRepositoryForStore(directory, directoryStore);
    const data = repository.getTranscript(transcriptScope(directory, sessionID));
    const state = directoryStore.getState();
    const sessionEntity = state.session.find((candidate) => candidate.id === sessionID);
    const revertMessageID = (sessionEntity as { revert?: { messageID?: string } } | undefined)?.revert?.messageID;
    return buildSessionMessageRecordsSnapshotFromSource({
      sessionID,
      messages: messagesFromTranscriptData(data),
      parts: data.partsByMessageID,
      revertMessageID,
    }).list;
  });

  const collectChildExports = useEvent(async (children: SessionNode[]): Promise<{ children: ChildSessionExport[]; skipped: number }> => {
    const results: ChildSessionExport[] = [];
    let skipped = 0;
    for (const child of children) {
      try {
        await sync.ensureSessionRenderable(child.session.id);
        const childRecords = readSessionExportRecords(child.session.id);
        const childTitle = child.session.title || t('sessions.sidebar.session.export.untitledSubagent');
        const childAgent = (child.session as Session & { agent?: string }).agent;
        const grandChildren = await collectChildExports(child.children);
        skipped += grandChildren.skipped;
        results.push({
          title: childTitle,
          agent: childAgent,
          records: childRecords,
          children: grandChildren.children,
        });
      } catch {
        skipped += collectNodeDescendantIds(child).length + 1;
      }
    }
    return { children: results, skipped };
  });

  const showSkippedSubtasksWarning = useEvent((count: number) => {
    if (count <= 0) return;
    toast.warning(count === 1
      ? t('sessions.sidebar.session.export.skippedSubtaskSingle', { count })
      : t('sessions.sidebar.session.export.skippedSubtaskMany', { count }));
  });

  const doExportSession = useEvent(async (includeSubtasks: boolean) => {
    if (!sessionDirectory) {
      toast.error(t('sessions.sidebar.session.export.nothingToExport'));
      return;
    }

    await sync.ensureSessionRenderable(session.id);

    const records = readSessionExportRecords(session.id);
    if (records.length === 0) {
      toast.error(t('sessions.sidebar.session.export.nothingToExport'));
      return;
    }

    let childExports: ChildSessionExport[] | undefined;
    let skippedSubtaskCount = 0;
    if (includeSubtasks && node.children.length > 0) {
      const collected = await collectChildExports(node.children);
      childExports = collected.children;
      skippedSubtaskCount = collected.skipped;
    }

    const markdown = formatSessionAsMarkdown(records, resolvedSession.title ?? null, childExports);
    const filename = buildExportFilename(resolvedSession.title ?? null);
    const savedPath = await saveAsMarkdownDesktop(markdown, filename);

    if (savedPath) {
      toast.success(t('sessions.sidebar.session.export.success'), {
        action: {
          label: t(getExportRevealLabelKey()),
          onClick: () => {
            void revealExportedMarkdown(savedPath).then((revealed) => {
              if (!revealed) {
                toast.error(t('sessions.sidebar.session.export.failedRevealPath'));
              }
            });
          },
        },
      });
      showSkippedSubtasksWarning(skippedSubtaskCount);
      return;
    }

    downloadAsMarkdown(markdown, filename);
    toast.success(t('sessions.sidebar.session.export.success'));
    showSkippedSubtasksWarning(skippedSubtaskCount);
  });
  const handleExportSession = useEvent(async () => {
    if (node.children.length > 0) {
      setExportIncludeSubtasks(true);
      setExportDialogOpen(true);
      return;
    }
    await doExportSession(false);
  });

  const handleOpenMiniChatWindow = useEvent(() => {
    if (!sessionDirectory) return;
    void invokeDesktop('desktop_open_session_mini_chat_window', {
      sessionId: session.id,
      directory: sessionDirectory,
      apiBaseUrl: getRuntimeApiBaseUrl(),
      clientToken: getRuntimeBearerTokenSync(),
    }).catch((error) => {
      console.warn('[session-sidebar] failed to open mini chat window', error);
    });
  });

  React.useLayoutEffect(() => {
    if (editingId !== session.id) {
      if (ownsRename) setOwnsRename(false);
      if (renameTargetRef.current === session.id) {
        renameTargetRef.current = null;
      }
      return;
    }
    if (!ownsRename || renameTargetRef.current === session.id) return;
    renameTargetRef.current = session.id;
    setRenameDraft(editTitle);
    queueMicrotask(() => renameInputRef.current?.select());
  }, [editingId, editTitle, session.id, ownsRename]);

  // Event handlers live above the rename early-return so useEvent hook order is
  // stable across edit vs display modes (rules-of-hooks).
  const handleMenuOpenChangeComplete = useEvent((open: boolean) => {
    if (!open && !isContextMenuOpen) setContextMenuAnchor(null);
    if (!open && pendingRenameRef.current) {
      const { id, title } = pendingRenameRef.current;
      pendingRenameRef.current = null;
      setOwnsRename(true);
      setEditingId(id);
      setEditTitle(title);
    }
  });

  const handleContextMenuOpenChange = useEvent((open: boolean) => {
    setIsContextMenuOpen(open);
  });

  const handleRowPointerEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (actionTooltipsArmed || event.pointerType === 'touch') return;
    // Arming remounts the action buttons; keep a keyboard-focused one until a later hover.
    const focused = event.currentTarget.ownerDocument.activeElement;
    if (focused instanceof HTMLElement && event.currentTarget.contains(focused) && focused !== event.currentTarget
      && !focused.hasAttribute('data-session-title')) return;
    setActionTooltipsArmed(true);
  };

  const handleRowFocus = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!actionTooltipsArmed && event.target.hasAttribute('data-session-title')) setActionTooltipsArmed(true);
  };

  // Open on the commit after the root mounts: Base UI plays the enter transition only for a
  // closed-to-open change, not for a root that mounts already open.
  React.useLayoutEffect(() => {
    if (contextMenuAnchor) setIsContextMenuOpen(true);
  }, [contextMenuAnchor]);

  const handleQuickPinPointerDown = useEvent((event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
  });

  const handleQuickPinMouseDown = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
  });

  const handleQuickPinClick = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setOpenSidebarMenuKey(null);
    togglePinnedSession(session.id);
  });

  // In the task view "Archive" only moves the session to the archived shelf
  // (Host settle); it never hides the session or clears its pin.
  const archiveSettlesInPlace = Boolean(setSessionSettled) && Boolean(secondaryMeta?.card || secondaryMeta?.slim) && !archivedBucket && !isSubtaskSession;
  const handleQuickArchiveClick = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setOpenSidebarMenuKey(null);
    if (archiveSettlesInPlace && setSessionSettled) {
      setSessionSettled(session.id, !isSettledSession);
      return;
    }
    handleDeleteSession(session, { archivedBucket });
  });

  const handleQuickHardDeleteClick = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setOpenSidebarMenuKey(null);
    // Quick row action matches pin+Shift: skip the confirm dialog.
    handleDeleteSession(session, { archivedBucket, hardDelete: true, skipConfirm: true });
  });

  const handleQuickUnpinClick = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setOpenSidebarMenuKey(null);
    togglePinnedSession(session.id);
  });

  const handleRefreshTranscript = useEvent(() => {
    if (!sessionDirectory || isTranscriptRefreshing) {
      return;
    }
    setIsTranscriptRefreshing(true);
    void (async () => {
      try {
        await sync.refreshSessionTranscript(session.id, { directory: sessionDirectory });
        toast.success(t('sessions.sidebar.session.menu.refreshTranscriptSuccess'));
      } catch {
        toast.error(t('sessions.sidebar.session.menu.refreshTranscriptFailed'));
      } finally {
        setIsTranscriptRefreshing(false);
      }
    })();
  });

  const handleOpenInEditorPointerDown = useEvent((event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
  });

  const handleOpenInEditorMouseDown = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
  });

  const handleOpenInEditorClick = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void runtimeApis?.vscode?.executeCommand('yuri.openSessionInEditor', session.id, sessionTitle);
  });

  const handleRowSelect = useEvent((event?: React.MouseEvent<HTMLButtonElement>) => {
    if (suppressNextSelectRef.current) {
      suppressNextSelectRef.current = false;
      return;
    }
    if (selectionModeEnabled) {
      event?.preventDefault();
      event?.stopPropagation();
      if (event?.shiftKey) {
        const rows = typeof document !== 'undefined'
          ? Array.from(document.querySelectorAll<HTMLElement>('[data-session-row]'))
          : [];
        const orderedIds = rows
          .map((el) => el.getAttribute('data-session-row'))
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        const currentAnchor = useSessionMultiSelectStore.getState().anchorId;
        const descendantsById = new Map<string, string[]>();
        descendantsById.set(session.id, collectNodeDescendantIds(node));
        setRowRange(currentAnchor, session.id, orderedIds, sessionDirectory ?? null, descendantsById);
        return;
      }
      toggleRowSelected(session.id, sessionDirectory ?? null, collectNodeDescendantIds(node));
      return;
    }
    handleSessionSelect(session.id, sessionDirectory, projectId, renderContext);
  });

  // The selection/active highlight is an inset rounded chip (Codex-style).
  // The primary click target is the inner title button; make the rest of the
  // highlighted box clickable too — but only for clicks that did not originate
  // from an interactive child (title button, chevron, action menu), so nothing
  // double-fires.
  const handleRowBackgroundClick = useEvent((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, input, [role="menuitem"], [role="menu"]')) return;
    handleRowSelect(event as unknown as React.MouseEvent<HTMLButtonElement>);
    const titleButton = event.currentTarget.querySelector<HTMLButtonElement>('[data-session-title]');
    if (titleButton && !mobileVariant) {
      titleButton.focus({ preventScroll: true });
      mouseFocusedTitleRef.current = true;
    }
  });

  const handleRowMouseDown = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.button === 2 || (event.button === 0 && event.ctrlKey && !selectionModeEnabled)) {
      suppressNextSelectRef.current = true;
    }
  });
  const handleRowPointerDown = useEvent((event: React.PointerEvent<HTMLButtonElement>) => {
    mouseFocusedTitleRef.current = event.pointerType === 'mouse';
    if (mobileVariant && event.pointerType === 'touch') {
      setIsTouchPressed(true);
    }
  });
  const handleRowPointerEnd = useEvent((event: React.PointerEvent<HTMLButtonElement>) => {
    if (mobileVariant && event.pointerType === 'touch') {
      setIsTouchPressed(false);
    }
  });
  const handleRowKeyDown = useEvent((event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Enter' || !mouseFocusedTitleRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    setOwnsRename(true);
    setEditingId(session.id);
    setEditTitle(sessionTitle);
  });
  const handleTitleClick = useEvent((event: React.MouseEvent<HTMLButtonElement>) => {
    handleRowSelect(event);
    if (!mouseFocusedTitleRef.current) return;
    const titleButton = event.currentTarget;
    window.requestAnimationFrame(() => {
      mouseFocusedTitleRef.current = true;
      titleButton.focus({ preventScroll: true });
    });
  });
  const handleRowBlur = useEvent(() => {
    mouseFocusedTitleRef.current = false;
  });
  const toggleSubsessionTree = useEvent(() => {
    if (!isExpanded && !isLoadingChildren) {
      setIsLoadingChildren(true);
      void sync.loadChildren(session.id, sessionDirectory)
        .catch(() => toast.error(t('sessions.sidebar.session.subsessions.loadFailed')))
        .finally(() => setIsLoadingChildren(false));
    }
    toggleParent(expansionKey);
  });

  if (editingId === session.id && ownsRename) {
    const handleEnableSmartTitle = async () => {
      handleCancelEdit();
      try {
        await requestSessionSmartTitle(session.id);
      } catch (error) {
        console.warn('[session-sidebar] failed to request smart title:', error);
      }
    };

    return (
      <div
        key={session.id}
        className="group relative my-0.5 flex items-center rounded-lg py-1.5 pr-2"
        style={{ paddingLeft: getSidebarRowPaddingLeft(depth) }}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0">
          <form
            ref={formRef}
            className="flex w-full items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              handleSaveEdit(renameDraft);
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) handleCancelEdit();
            }}
          >
            <input
              ref={renameInputRef}
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.target.value)}
              className="flex-1 min-w-0 bg-transparent typography-ui-label outline-none placeholder:text-muted-foreground"
              autoFocus
              placeholder={t('sessions.sidebar.session.menu.rename')}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Escape') {
                  handleCancelEdit();
                  return;
                }
              }}
            />
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { void handleEnableSmartTitle(); }}
              aria-label={t('sessions.sidebar.session.rename.smartTitle')}
              title={t('sessions.sidebar.session.rename.smartTitle')}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <Icon name="ai-generate-2" className="size-3.5" />
            </button>
            <button
              type="submit"
              onMouseDown={(event) => event.preventDefault()}
              aria-label={t('sessions.sidebar.session.rename.save')}
              title={t('sessions.sidebar.session.rename.save')}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <Icon name="check" className="size-3.5" />
            </button>
          </form>
          {!isMinimalMode ? (
            <div className="flex items-center justify-between gap-3 text-muted-foreground/60 min-w-0 overflow-hidden leading-tight" style={{ fontSize: 'calc(var(--text-ui-label) * 0.85)' }}>
              <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                {hasChildren && !isPinnedContext && !isSubtaskSession ? <span className="inline-flex items-center justify-center flex-shrink-0">{isExpanded ? <Icon name="arrow-down-s" className="h-3 w-3" /> : <Icon name="arrow-right-s" className="h-3 w-3" />}</span> : null}
                <span className="flex-shrink-0">{sessionUpdatedLabel}</span>
                {hasSecondaryProjectLabel ? <span className="truncate">{secondaryMeta?.projectLabel}</span> : null}
                {secondaryBranchLabel ? <span className="inline-flex min-w-0 items-center gap-0.5"><Icon name="git-branch" className="h-3 w-3 flex-shrink-0" /><span className="truncate">{secondaryBranchLabel}</span></span> : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const isStreaming = hasSessionActivity;
  const isTitleGenerating = generationActive && generationExpiresAt > Date.now() && expiredGeneration !== generationExpiresAt;
  const pendingPermissionCount = sessionPermissions.length;
  // Pending ask-tool questions outrank the busy spinner: the session is
  // waiting on the user, so the trailing marker should read as a Question
  // tip (highlighted question icon) rather than a loading ring.
  const hasPendingQuestion = sessionQuestions.length > 0;
  // Selected rows still show the unread dot. Completion must not look already
  // read just because this session is the one open in the transcript.
  const showUnreadStatus = !hasPendingQuestion && !isStreaming && needsAttention;
  // Task-view card (t3-style): header = project icon + name on the left and ONE
  // small status slot on the right (waiting chip, "Running 3m", or the time);
  // then the title, then the branch. Ready is unlabeled; unread cards add an
  // inline dot before the project name and a bolder title, never a trailing marker.
  // In-flight titles recede.
  // Nothing on the row repeats the status.
  const isCardRow = Boolean(secondaryMeta?.card);
  const isSlimRow = Boolean(secondaryMeta?.slim);
  const cardWaiting = hasPendingQuestion || pendingPermissionCount > 0;
  const cardWorking = !cardWaiting && isStreaming;
  // Receding is for idle in-flight rows only; a selected row must never read
  // dimmer than an unselected one.
  const rowIsEmphasized = isActive || isRowSelected;
  const cardUnread = isCardRow && showUnreadStatus;
  const showStatusMarker = !isCardRow && (hasPendingQuestion || isStreaming || showUnreadStatus);
  const cardStatusLabel = t(hasPendingQuestion
    ? 'sessions.sidebar.session.status.questionRequired'
    : 'sessions.sidebar.session.status.permissionRequired');
  const runStartedAt = secondaryMeta?.runStartedAt ?? null;
  const cardStatusSlot = cardWaiting
    ? (
        <span className="inline-flex items-center gap-1 text-[10px] font-medium leading-none text-status-warning" aria-label={cardStatusLabel} title={cardStatusLabel}>
          <Icon name={hasPendingQuestion ? 'question' : 'shield'} className="h-3 w-3" />
          <span>{cardStatusLabel}</span>
        </span>
      )
    : cardWorking
      ? <TaskRunningStatus startedAt={runStartedAt} />
      : <span className={cn('text-[10px] leading-none tabular-nums', rowIsEmphasized ? 'text-foreground/70' : 'text-muted-foreground/70')}>{sessionCompactUpdatedLabel}</span>;
  // Trailing status owns a shrink-0 gutter on the right (same idea as hover
  // action padding): question tip while awaiting input, context-style ring
  // while busy, slightly larger info dot when unread. Hide when row actions
  // take over so the two never fight for the same edge.
  const hideTrailingStatusOnActionReveal = !alwaysShowActions || isVSCode;
  // The card's top-right status slot yields to the action icons, same as the
  // trailing marker on regular rows.
  const cardStatusHiddenClass = hideTrailingStatusOnActionReveal
    ? cn('group-hover:invisible group-focus-within:invisible', isSessionMenuOpen && 'invisible')
    : isSessionMenuOpen ? 'invisible' : '';
  const statusMarkerContent = hasPendingQuestion
    ? (
        <span
          className="inline-flex h-3.5 w-3.5 items-center justify-center"
          aria-label={t('sessions.sidebar.session.status.questionRequired')}
          title={t('sessions.sidebar.session.status.questionRequired')}
        >
          <Icon name="question" className="h-3.5 w-3.5 text-primary" />
        </span>
      )
    : isStreaming
      ? (
          <span
            className="inline-flex h-3.5 w-3.5 items-center justify-center"
            aria-label={t('sessions.sidebar.session.status.active')}
            title={t('sessions.sidebar.session.status.active')}
          >
            <SessionBusyIndicator />
          </span>
        )
      : (
          <span
            className="inline-flex h-3.5 w-3.5 items-center justify-center"
            aria-label={t('sessions.sidebar.session.status.unread')}
            title={t('sessions.sidebar.session.status.unread')}
          >
            <span className="h-2 w-2 rounded-full bg-[var(--status-info)]" />
          </span>
        );
  // Subsession chevron: align with the folder-icon column; idle hidden, hover only
  // (touch / alwaysShowActions keeps it visible).
  // Pinned rows stay flat — no expand chrome and no nested children (indent noise).
  const canExpandSubsessions = !isPinnedContext && !isSubtaskSession && hasChildren;
  const hideChevronUntilHover = canExpandSubsessions && !alwaysShowActions && !isLoadingChildren;
  const subsessionChevronLeft = getSidebarRowPaddingLeft(Math.max(0, depth - 1));
  const subsessionChevron = canExpandSubsessions ? (
    <span
      role="button"
      tabIndex={0}
      aria-expanded={isExpanded}
      aria-busy={isLoadingChildren}
      onClick={(event) => {
        event.stopPropagation();
        // Blur pointer-click focus so hover-only chevron / row action chrome
        // resets on mouse-leave instead of sticking via :focus-within.
        event.currentTarget.blur();
        toggleSubsessionTree();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          toggleSubsessionTree();
        }
      }}
      style={{
        minWidth: 14,
        minHeight: 14,
        left: subsessionChevronLeft,
      }}
      className={cn(
        'absolute inline-flex h-3.5 w-3.5 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 transition-opacity',
        isMinimalMode ? 'top-1/2 -translate-y-1/2' : 'top-[14.5px] -translate-y-1/2',
        hideChevronUntilHover
          ? 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto'
          : '',
      )}
      aria-label={isExpanded
        ? t('sessions.sidebar.session.subsessions.collapse')
        : t('sessions.sidebar.session.subsessions.expand')}
    >
      {isLoadingChildren
        ? <SessionBusyIndicator size={12} />
        : isExpanded ? <Icon name="arrow-down-s" className="h-3 w-3" /> : <Icon name="arrow-right-s" className="h-3 w-3" />}
    </span>
  ) : null;

  const streamingIndicator = isZombie
    ? <Icon name="error-warning" className="h-4 w-4 text-status-warning" />
    : null;

  const renderSessionMenuItems = ({
    Item,
    Separator,
    Sub,
    SubTrigger,
    SubContent,
  }: {
    Item: React.ElementType;
    Separator: React.ElementType;
    Sub: React.ElementType;
    SubTrigger: React.ElementType;
    SubContent: React.ElementType;
  }) => antigravity ? (
    <>
      <Item onClick={() => { pendingRenameRef.current = { id: session.id, title: sessionTitle }; }} className="[&>svg]:mr-1">
        <Icon name="pencil-ai" className="mr-1 h-4 w-4" />
        {t('sessions.sidebar.session.menu.rename')}
      </Item>
      <Item className="text-destructive/80 focus:text-destructive/80 [&>svg]:mr-1" onClick={() => handleDeleteSession(session, { hardDelete: true })}>
        <Icon name="delete-bin" className="mr-1 h-4 w-4 text-inherit" />
        {t('sessions.sidebar.bulkActions.delete')}
      </Item>
    </>
  ) : (
    <>
      <Item onClick={() => togglePinnedSession(session.id)} className="[&>svg]:mr-1">
        {isPinnedSession ? <Icon name="unpin" className="mr-1 h-4 w-4" /> : <Icon name="pushpin" className="mr-1 h-4 w-4" />}
        {isPinnedSession ? t('sessions.sidebar.session.menu.unpin') : t('sessions.sidebar.session.menu.pin')}
      </Item>
      {!isSubtaskSession ? (
        <Item onClick={() => {
          if (unseenCount > 0) {
            markSessionViewed(session.id);
          } else {
            void markSessionUnread(session.id, sessionDirectory || undefined).catch(() => toast.error(t('sessions.sidebar.session.menu.markUnreadFailed')));
          }
        }} className="[&>svg]:mr-1">
          <Icon name={unseenCount > 0 ? 'mail-open' : 'mail'} className="mr-1 h-4 w-4" />
          {unseenCount > 0 ? t('sessions.sidebar.session.menu.markRead') : t('sessions.sidebar.session.menu.markUnread')}
        </Item>
      ) : null}
      <Item
        onClick={() => {
          // Defer rename until dropdown close transition completes.
          // onOpenChangeComplete fires after animation + focus cleanup are done,
          // avoiding focus stealing from Base UI's unmount cleanup.
          pendingRenameRef.current = { id: session.id, title: sessionTitle };
        }}
        className="[&>svg]:mr-1"
      >
        <Icon name="pencil-ai" className="mr-1 h-4 w-4" />
        {t('sessions.sidebar.session.menu.rename')}
      </Item>
      {isSessionSharingAvailable() && !resolvedSession.share ? (
        <Item onClick={() => handleShareSession(resolvedSession)} className="[&>svg]:mr-1">
          <Icon name="share-2" className="mr-1 h-4 w-4" />
          {t('sessions.sidebar.session.menu.share')}
        </Item>
      ) : isSessionSharingAvailable() && resolvedSession.share ? (
        <>
          <Item onClick={() => { if (resolvedSession.share?.url) handleCopyShareUrl(resolvedSession.share.url, session.id); }} className="[&>svg]:mr-1">
            {copiedSessionId === session.id
              ? <><Icon name="check" className="mr-1 h-4 w-4"  style={{ color: 'var(--status-success)' }}/>{t('sessions.sidebar.session.menu.copied')}</>
              : <><Icon name="file-copy" className="mr-1 h-4 w-4" />{t('sessions.sidebar.session.menu.copyLink')}</>}
          </Item>
          <Item onClick={() => handleUnshareSession(session.id)} className="[&>svg]:mr-1">
            <Icon name="link-unlink-m" className="mr-1 h-4 w-4" />
            {t('sessions.sidebar.session.menu.unshare')}
          </Item>
        </>
      ) : null}
      <Item onClick={() => { void handleExportSession(); }} className="[&>svg]:mr-1">
        <Icon name="download" className="mr-1 h-4 w-4" />
        {t('sessions.sidebar.session.menu.exportMarkdown')}
      </Item>
      <Item
        disabled={!sessionDirectory || isTranscriptRefreshing}
        onClick={() => { handleRefreshTranscript(); }}
        className="[&>svg]:mr-1"
      >
        <Icon name="refresh" className={cn('mr-1 h-4 w-4', isTranscriptRefreshing && 'animate-spin')} />
        {t('sessions.sidebar.session.menu.refreshTranscript')}
      </Item>
      {isMultiRunLikeSession ? (
        <Item onClick={() => setFusionDialogOpen(true)} className="[&>svg]:mr-1">
          <FusionIcon className="mr-1 h-4 w-4" />
          {t('sessions.sidebar.session.menu.runFusion')}
        </Item>
      ) : null}

      {sessionDirectory && !archivedBucket ? (() => {
        const scopeFolders = getFoldersForScope(sessionDirectory);
        const currentFolderId = getSessionFolderId(sessionDirectory, session.id);
        return (
          <>
            <Separator />
            <Sub>
              <SubTrigger className="[&>svg]:mr-1"><Icon name="folder" className="h-4 w-4" />{t('sessions.sidebar.folders.moveToFolder')}</SubTrigger>
              <SubContent className="min-w-[180px]">
                {scopeFolders.length === 0 ? (
                  <Item disabled className="text-muted-foreground">{t('sessions.sidebar.folders.none')}</Item>
                ) : (
                  scopeFolders.map((folder) => (
                    <Item key={folder.id} onClick={() => { if (currentFolderId === folder.id) removeSessionFromFolder(sessionDirectory, session.id); else addSessionToFolder(sessionDirectory, folder.id, session.id); }}>
                      <span className="flex-1 truncate">{folder.name}</span>
                      {currentFolderId === folder.id ? <Icon name="check" className="ml-2 h-3.5 w-3.5 text-primary flex-shrink-0" /> : null}
                    </Item>
                  ))
                )}
                <Separator />
                <Item onClick={() => { const newFolder = createFolderAndStartRename(sessionDirectory); if (!newFolder) return; addSessionToFolder(sessionDirectory, newFolder.id, session.id); }}>
                  <Icon name="add" className="mr-1 h-4 w-4" />
                  {t('sessions.sidebar.folders.newFolderEllipsis')}
                </Item>
                {currentFolderId ? (
                  <Item onClick={() => { removeSessionFromFolder(sessionDirectory, session.id); }} className="text-destructive focus:text-destructive">
                    <Icon name="close" className="mr-1 h-4 w-4 text-inherit" />
                    {t('sessions.sidebar.folders.removeFromFolder')}
                  </Item>
                ) : null}
              </SubContent>
            </Sub>
          </>
        );
      })() : null}

      {isElectron ? (
        <Item
          disabled={!sessionDirectory}
          onClick={handleOpenMiniChatWindow}
          className="[&>svg]:mr-1"
        >
          <Icon name="window" className="mr-1 h-4 w-4" />
          <span className="truncate">{t('sessions.sidebar.session.menu.openMiniChatWindow')}</span>
        </Item>
      ) : null}

      <Separator />
      {!archivedBucket ? (
        archiveSettlesInPlace && isSettledSession ? (
          <Item className="[&>svg]:mr-1" onClick={() => setSessionSettled?.(session.id, false)}>
            <Icon name="undo-2" className="mr-1 h-4 w-4" />
            {t('sessions.sidebar.session.menu.unsettle')}
          </Item>
        ) : (
          <Item
            className="[&>svg]:mr-1"
            onClick={() => (archiveSettlesInPlace && setSessionSettled
              ? setSessionSettled(session.id, true)
              : handleDeleteSession(session, { archivedBucket }))}
          >
            <Icon name="inbox-archive" className="mr-1 h-4 w-4" />
            {t('sessions.sidebar.bulkActions.archive')}
          </Item>
        )
      ) : null}
      <Item className="text-destructive/80 focus:text-destructive/80 [&>svg]:mr-1" onClick={() => handleDeleteSession(session, { archivedBucket, hardDelete: true })}>
        <Icon name="delete-bin" className="mr-1 h-4 w-4 text-inherit" />
        {t('sessions.sidebar.bulkActions.delete')}
      </Item>
    </>
  );

  const contextMenuContent = contextMenuAnchor === null ? null : (
    <ContextMenu.Portal>
      <ContextMenu.Positioner anchor={contextMenuAnchor} className="app-region-no-drag z-50">
        <ContextMenu.Popup
          data-slot="dropdown-menu-content"
          finalFocus={() => (renamingFolderId || editingIdRef.current) ? false : true}
          style={{
            color: 'var(--surface-elevated-foreground)',
          }}
          className={cn(dropdownMenuPopupClass, 'yuri-session-context-menu min-w-[180px]')}
        >
          {renderSessionMenuItems({
            Item: ({ className, ...itemProps }: React.ComponentProps<typeof ContextMenu.Item>) => (
              <ContextMenu.Item className={cn(dropdownMenuItemClass, className)} {...itemProps} />
            ),
            Separator: ({ className, ...separatorProps }: React.ComponentProps<typeof ContextMenu.Separator>) => (
              <ContextMenu.Separator className={cn(dropdownMenuSeparatorClass, className)} {...separatorProps} />
            ),
            Sub: ContextMenu.SubmenuRoot,
            SubTrigger: ({ className, children, ...triggerProps }: React.ComponentProps<typeof ContextMenu.SubmenuTrigger>) => (
              <ContextMenu.SubmenuTrigger className={cn(dropdownMenuSubTriggerClass, className)} {...triggerProps}>
                {children}
                <Icon name="arrow-right-s" className="ml-auto size-3.5" />
              </ContextMenu.SubmenuTrigger>
            ),
            SubContent: ({ className, children, ...popupProps }: React.ComponentProps<typeof ContextMenu.Popup>) => (
              <ContextMenu.Portal>
                <ContextMenu.Positioner className="app-region-no-drag z-50">
                  <ContextMenu.Popup
                    data-slot="dropdown-menu-sub-content"
                    style={{
                      color: 'var(--surface-elevated-foreground)',
                    }}
                    className={cn(dropdownMenuPopupClass, 'yuri-session-context-menu', className)}
                    {...popupProps}
                  >
                    {children}
                  </ContextMenu.Popup>
                </ContextMenu.Positioner>
              </ContextMenu.Portal>
            ),
          })}
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  );

  return (
    <React.Fragment key={session.id}>
      <DraggableSessionRow sessionId={session.id} sessionDirectory={sessionDirectory ?? null} sessionTitle={sessionTitle}>
              <SessionRowLayout
                ref={rowElementRef}
                active={isActive}
                selected={isRowSelected}
                data-session-row={session.id}
                data-session-scope={sessionDirectory ?? ''}
                data-session-focus-scope={renderContext}
                data-session-focus-key={rowFocusKey}
                data-session-project-id={projectId ?? ''}
                data-session-archived={archivedBucket ? '1' : '0'}
                data-session-depth={depth}
                onClick={handleRowBackgroundClick}
                onPointerEnter={handleRowPointerEnter}
                onFocus={handleRowFocus}
                {...sessionRowContextMenuTriggerProps(setContextMenuAnchor)}
                data-popup-open={isContextMenuOpen ? '' : undefined}
                className={cn(
                  // Full-width chip; nest indent lives on the inner content row
                  // so ContextMenu render-prop merges cannot drop paddingLeft.
                  // Codex-style: inset neutral chip — never theme/primary tint.
                  isActive && !isRowSelected && SIDEBAR_ROW_ACTIVE_CLASS,
                  isRowSelected && SIDEBAR_ROW_ACTIVE_CLASS,
                  !isActive && !isRowSelected && SIDEBAR_ROW_HOVER_CLASS,
                  isSlimRow && 'py-1',
                )}
              >
          {subsessionChevron}
          <SessionRowContent depth={depth}>
          <div className="flex min-w-0 flex-1 items-center">
              {/* Inherit sidebar TooltipProvider — no delayDuration here, so
                  Base UI grouping can hand the hover card between rows. */}
              <Tooltip onOpenChange={setHoverDetailsOpen}>
                <TooltipTrigger asChild>
                  <SessionRowTitle
                    type="button"
                    data-session-title
                    onPointerDown={handleRowPointerDown}
                    onPointerUp={handleRowPointerEnd}
                    onPointerCancel={handleRowPointerEnd}
                    onMouseDown={handleRowMouseDown}
                    onKeyDown={handleRowKeyDown}
                    onBlur={handleRowBlur}
                    onClick={handleTitleClick}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (!mobileVariant && canUseElectronDesktopIPC()) {
                        handleOpenMiniChatWindow();
                      }
                    }}
                    className={cn(
                      // No padding transition: busy ring / unread dot must snap away
                      // the moment hover reveals actions (no slide-with-padding).
                      isTouchPressed && 'bg-[color-mix(in_srgb,var(--surface-foreground)_8%,transparent)]',
                      isCardRow && 'gap-0.5',
                      !isCardRow && actionPaddingClass,
                    )}
                  >
                    {isCardRow ? (
                      // Actions sit over the top-right status slot, so only this
                      // header line makes room for them; title and branch keep full width.
                      <div className={cn('flex h-5 w-full min-w-0 items-center gap-1 overflow-hidden', actionPaddingClass)}>
                        <TaskProjectBadge project={secondaryMeta?.project} />
                        {cardUnread && !cardWaiting ? <TaskUnreadDot /> : null}
                        <span className={cn('min-w-0 flex-1 truncate text-xs leading-4', rowIsEmphasized ? 'text-foreground/80' : 'text-muted-foreground')}>
                          {secondaryMeta?.projectLabel}
                        </span>
                        <span className={cn('shrink-0', cardStatusHiddenClass)}>{cardStatusSlot}</span>
                      </div>
                    ) : null}
                    <div className="flex w-full items-center min-w-0 flex-1 gap-1 overflow-hidden">
                      {isSlimRow ? <TaskProjectBadge project={secondaryMeta?.project} /> : null}
                      <div
                        className={cn(
                          'block min-w-0 flex-1 truncate text-foreground',
                          isSlimRow ? 'typography-meta' : isCardRow ? 'text-[0.8125rem]' : 'typography-ui-label',
                          isSlimRow && !rowIsEmphasized && 'text-muted-foreground',
                          cardUnread ? 'font-medium' : 'font-normal',
                          isTitleGenerating && 'animate-text-shimmer',
                        )}
                        aria-busy={isTitleGenerating || undefined}
                      >
                        {renderHighlightedText(sessionTitle, normalizedSessionSearchQuery)}
                      </div>
                      {antigravity ? <AntigravityMark className="size-3.5" /> : null}
                      {sessionChangeCounts ? (
                        <span className="shrink-0 typography-micro tabular-nums text-muted-foreground">
                          {sessionChangeCounts}
                        </span>
                      ) : null}
                      {isSlimRow ? (
                        <span className={cn('shrink-0 text-[10px] leading-none tabular-nums text-muted-foreground/70', cardStatusHiddenClass)}>{sessionCompactUpdatedLabel}</span>
                      ) : null}
                      {isAssistantSession ? <Icon name="ai-agent" className="size-3 shrink-0 text-muted-foreground" aria-label="Assistant" /> : null}
                      {pendingPermissionCount > 0 && !isCardRow ? (
                        <span className="inline-flex items-center gap-1 rounded bg-destructive/10 px-1 py-0.5 text-[0.7rem] text-destructive flex-shrink-0" title={t('sessions.sidebar.session.status.permissionRequired')} aria-label={t('sessions.sidebar.session.status.permissionRequired')}>
                          <Icon name="shield" className="h-3 w-3" />
                          <span className="leading-none">{pendingPermissionCount}</span>
                        </span>
                      ) : null}
                      {/* Trailing question/busy/unread marker: shrink-0 so title truncates before it.
                          Snap hide on hover (no opacity/padding fade) so the tip/ring/dot
                          vanishes the instant row actions take the edge. */}
                      {showStatusMarker ? (
                        <span
                          className={cn(
                            'inline-flex shrink-0 items-center justify-center transition-none',
                            hideTrailingStatusOnActionReveal
                              ? cn(
                                  'group-hover:hidden group-focus-within:hidden',
                                  isSessionMenuOpen ? 'hidden' : '',
                                )
                              : isSessionMenuOpen
                                ? 'invisible'
                                : '',
                          )}
                        >
                          {statusMarkerContent}
                        </span>
                      ) : null}
                      {shortcutNumber ? <SessionShortcutHint number={shortcutNumber} /> : null}
                    </div>
                    {!isCardRow && !isSlimRow && !isVSCode ? (() => {
                       if (isPinnedContext) {
                         const pinnedProjectLabel = secondaryMeta?.projectLabel?.trim() || null;
                         const pinnedBranchLabel = secondaryBranchLabel?.trim() || null;
                        if (!pinnedProjectLabel && !pinnedBranchLabel) return null;
                        const pinnedMetaTitle = [pinnedProjectLabel, pinnedBranchLabel].filter(Boolean).join(' · ');
                        return (
                          <div
                            data-session-pinned-meta
                            className="mt-0.5 flex w-full min-w-0 items-center gap-1.5 overflow-hidden text-[10px] leading-3.5 text-muted-foreground/70"
                            title={pinnedMetaTitle}
                          >
                            {pinnedProjectLabel ? (
                              <span className="inline-flex min-w-0 max-w-[55%] shrink-0 items-center gap-1">
                                <Icon name="folder" className="size-2.5 shrink-0" aria-hidden="true" />
                                <span className="truncate">
                                  {renderHighlightedText(pinnedProjectLabel, normalizedSessionSearchQuery)}
                                </span>
                              </span>
                            ) : null}
                            {pinnedBranchLabel ? (
                              <span className="inline-flex min-w-0 flex-1 items-center gap-1">
                                <Icon name="git-branch" className="size-2.5 shrink-0" aria-hidden="true" />
                                <span className="min-w-0 flex-1 truncate">
                                  {renderHighlightedText(pinnedBranchLabel, normalizedSessionSearchQuery)}
                                </span>
                              </span>
                            ) : null}
                          </div>
                        );
                      }
                      if (!worktreeFooterLabel) return null;
                      return (
                        <div
                          data-session-worktree-footer
                          className="mt-0.5 flex w-full min-w-0 items-center gap-1 overflow-hidden text-[10px] leading-3.5 text-muted-foreground/70"
                          title={worktreeFooterLabel}
                        >
                          <Icon name="git-branch" className="size-2.5 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">
                            {renderHighlightedText(worktreeFooterLabel, normalizedSessionSearchQuery)}
                          </span>
                        </div>
                      );
                    })() : null}
                    {isCardRow ? (
                      <div className={cn('flex h-4 w-full min-w-0 items-center gap-1 overflow-hidden text-[10px] leading-4', rowIsEmphasized ? 'text-foreground/60' : 'text-muted-foreground/60')}>
                         {secondaryBranchLabel ? (
                          <>
                            <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                              <Icon name="git-branch" className="size-2.5" />
                            </span>
                             <span className="min-w-0 flex-1 truncate">{secondaryBranchLabel}</span>
                          </>
                         ) : !checkoutBranch && secondaryMeta?.branchState === 'loading' ? (
                          <>
                            <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                              <Icon name="git-branch" className="size-2.5" />
                            </span>
                            <span className="min-w-0 flex-1 animate-pulse truncate">{t('common.loading')}</span>
                          </>
                        ) : secondaryMeta?.pathLabel ? (
                          <>
                            <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                              <Icon name="folder-open" className="size-2.5" />
                            </span>
                            <span className="min-w-0 flex-1 truncate">{secondaryMeta.pathLabel}</span>
                          </>
                        ) : <span className="flex-1" />}
                        {isPinnedSession ? <Icon name="pushpin-2-fill" className="size-2.5 shrink-0" aria-label={t('sessions.sidebar.session.actions.pinned')} /> : null}
                      </div>
                    ) : null}
                  </SessionRowTitle>
                </TooltipTrigger>
                {/* VS Code already shows project context via workspace headers, so
                    the per-row metadata card is redundant noise there.
                    Elsewhere: floating detail card (not inline) — title, time,
                    folder/project, branch. Top-left aligned to the row. */}
                {!isVSCode ? (
                <TooltipContent
                  side="right"
                  align="start"
                  sideOffset={8}
                  className="w-72 max-w-[min(18rem,calc(100vw-2rem))] px-3 py-2.5 text-left shadow-md"
                >
                  {/* Hover card title: wrap (no truncate) so the full session name stays readable. */}
                  {hoverDetailsOpen ? (
                    <SessionHoverDetails
                      session={resolvedSession}
                      title={sessionTitle}
                      time={sessionCompactUpdatedLabel}
                      projectLabel={secondaryMeta?.projectLabel}
                      project={secondaryMeta?.project}
                      projectId={projectId}
                      indexedWorkspaceId={readSessionWorkspaceId(session)}
                       branch={checkoutBranch ?? worktree?.branch ?? secondaryBranchLabel}
                       worktree={worktree}
                      directory={sessionDirectory}
                    />
                  ) : null}
                </TooltipContent>
                ) : null}
              </Tooltip>
          </div>
          </SessionRowContent>

          {streamingIndicator && !mobileVariant ? (
            <div className={cn('absolute top-1/2 -translate-y-1/2 z-10', isMinimalMode ? 'right-0' : 'right-[30px]')}>
              {streamingIndicator}
            </div>
          ) : null}

          <SessionRowActions visible={isSessionMenuOpen || (alwaysShowActions && !isVSCode)} className={cn(
            // Instant show/hide with the trailing status marker — no opacity fade.
            'absolute right-1 top-1/2 z-10 flex -translate-y-1/2 items-center gap-1 transition-none group-has-[[data-sidebar-shortcut-number]]:hidden',
            isSessionMenuOpen
              ? 'opacity-100'
              : (alwaysShowActions && !isVSCode)
                ? 'opacity-100'
                : cn('opacity-0', revealOnHoverClass),
            // Card rows: pinned to the top-right corner over the status slot.
            isCardRow && 'top-1.5 translate-y-0',
          )}>
            {/* No fade veil — title button reserves pr on hover so icons own their space. */}
            {showQuickPinAction && !antigravity ? (
              <QuickSessionAction
                tooltip={actionTooltipsArmed}
                pinned={isPinnedSession}
                pinLabel={t(isPinnedSession ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin')}
                buttonSizeClass={actionButtonSizeClass}
                iconSizeClass={actionIconSizeClass}
                onPointerDown={handleQuickPinPointerDown}
                onMouseDown={handleQuickPinMouseDown}
                onPin={handleQuickPinClick}
              />
            ) : null}
            {showQuickUnpinAction && !antigravity ? (
              <RowActionTooltip enabled={actionTooltipsArmed} label={t('sessions.sidebar.session.actions.pinned')}>
                  <button
                    type="button"
                    className={cn(
                      'inline-flex items-center justify-center rounded-md text-foreground hover:bg-[color-mix(in_srgb,var(--surface-foreground)_8%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 transition-none',
                      actionButtonSizeClass,
                    )}
                    aria-label={t('sessions.sidebar.session.actions.pinned')}
                    onPointerDown={handleQuickPinPointerDown}
                    onMouseDown={handleQuickPinMouseDown}
                    onClick={handleQuickUnpinClick}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    <Icon name="pushpin-2-fill" className={actionIconSizeClass} />
                  </button>
              </RowActionTooltip>
            ) : null}
            {showOpenInEditorAction && !antigravity ? (
              <RowActionTooltip enabled={actionTooltipsArmed} label={t('sessions.sidebar.session.actions.openInEditor')}>
                  <button
                    type="button"
                    className={cn(
                      'inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-[color-mix(in_srgb,var(--surface-foreground)_8%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 transition-none',
                      actionButtonSizeClass,
                    )}
                    aria-label={t('sessions.sidebar.session.actions.openInEditor')}
                    onPointerDown={handleOpenInEditorPointerDown}
                    onMouseDown={handleOpenInEditorMouseDown}
                    onClick={handleOpenInEditorClick}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    <Icon name="external-link" className={actionIconSizeClass} />
                  </button>
              </RowActionTooltip>
            ) : null}
            <QuickArchiveAction
              tooltip={actionTooltipsArmed}
              archiveLabel={t(archiveSettlesInPlace && isSettledSession ? 'sessions.sidebar.session.menu.unsettle' : 'sessions.sidebar.bulkActions.archive')}
              restore={archiveSettlesInPlace && isSettledSession}
              deleteLabel={t('sessions.sidebar.bulkActions.delete')}
              deleteOnly={antigravity || archivedBucket === true}
              buttonSizeClass={actionButtonSizeClass}
              iconSizeClass={actionIconSizeClass}
              revealClassName={
                isMinimalMode && !alwaysShowActions && !isSessionMenuOpen
                  ? cn('opacity-0', revealOnHoverClass)
                  : 'opacity-100'
              }
              onPointerDown={handleQuickPinPointerDown}
              onMouseDown={handleQuickPinMouseDown}
              onArchive={handleQuickArchiveClick}
              onDelete={handleQuickHardDeleteClick}
            />
          </SessionRowActions>
              </SessionRowLayout>
        {contextMenuAnchor ? (
          <SessionRowContextMenuRoot open={isContextMenuOpen} onOpenChange={handleContextMenuOpenChange} onOpenChangeComplete={handleMenuOpenChangeComplete}>
            {contextMenuContent}
          </SessionRowContextMenuRoot>
        ) : null}
      </DraggableSessionRow>
      {!isPinnedContext && hasChildren && isExpanded
        ? node.children.map((child): React.ReactNode => {
          const childRenderExtras: SessionNodeChildRenderExtras = childRenderExtrasFor
            ? childRenderExtrasFor(child)
            : {
                subtreeContainsActive,
                subtreeContainsEditing,
                menuOpenSessionId,
                nodeStructureKey: '',
              };
          return renderSessionNode(
            child,
            depth + 1,
            sessionDirectory ?? groupDirectory,
            projectId,
            archivedBucket,
            undefined,
            renderContext,
            childRenderExtras,
          );
        })
        : null}
      <Dialog open={exportDialogOpen} onOpenChange={setExportDialogOpen}>
        <DialogContent showCloseButton={false} className="max-w-sm gap-5">
          <DialogHeader>
            <DialogTitle>{t('sessions.sidebar.session.export.dialog.title')}</DialogTitle>
            <DialogDescription>
              {descendantCount === 1
                ? t('sessions.sidebar.session.export.dialog.descriptionSingle', { count: descendantCount })
                : t('sessions.sidebar.session.export.dialog.descriptionMany', { count: descendantCount })}
            </DialogDescription>
          </DialogHeader>
          <label className="flex items-center gap-2 typography-ui-label cursor-pointer">
            <input
              type="checkbox"
              checked={exportIncludeSubtasks}
              onChange={(e) => setExportIncludeSubtasks(e.target.checked)}
              className="h-4 w-4 rounded border-border accent-primary"
            />
            {t('sessions.sidebar.session.export.dialog.includeSubtasks')}
          </label>
          <DialogFooter>
            <Button
              type="button"
              onClick={() => setExportDialogOpen(false)}
              variant="outline"
              size="sm"
            >
              {t('sessions.sidebar.dialogs.cancel')}
            </Button>
            <Button
              type="button"
              onClick={() => {
                setExportDialogOpen(false);
                void doExportSession(exportIncludeSubtasks);
              }}
              size="sm"
            >
              {t('sessions.sidebar.session.export.dialog.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {isMultiRunLikeSession ? (
        <MultiRunFusionDialog
          session={resolvedSession}
          open={fusionDialogOpen}
          onOpenChange={setFusionDialogOpen}
        />
      ) : null}
    </React.Fragment>
  );
}

const getNodeSessionDirectory = (node: SessionNode): string | null => {
  return normalizePath((node.session as Session & { directory?: string | null }).directory ?? null);
};

const isSecondaryMetaEqual = (prev?: SecondaryMeta | null, next?: SecondaryMeta | null): boolean => {
  return (prev?.projectLabel ?? null) === (next?.projectLabel ?? null)
    && (prev?.branchLabel ?? null) === (next?.branchLabel ?? null)
    && Boolean(prev?.card) === Boolean(next?.card)
    && Boolean(prev?.slim) === Boolean(next?.slim)
    && (prev?.branchState ?? null) === (next?.branchState ?? null)
    && (prev?.pathLabel ?? null) === (next?.pathLabel ?? null)
    && (prev?.project ?? null) === (next?.project ?? null)
    && (prev?.runStartedAt ?? null) === (next?.runStartedAt ?? null);
};

const getMenuSessionIdFromKey = (props: Props): string | null => {
  if (!props.openSidebarMenuKey) return null;
  const bucketTag = props.archivedBucket ? 'archived' : 'active';
  const prefix = `${props.renderContext ?? 'project'}:${bucketTag}:`;
  return props.openSidebarMenuKey.startsWith(prefix)
    ? props.openSidebarMenuKey.slice(prefix.length)
    : null;
};

const getRelevantMenuSessionId = (props: Props): string | null => {
  return props.menuOpenSessionId ?? getMenuSessionIdFromKey(props);
};

const subtreeContainsSession = (
  props: Props,
  sessionId: string | null,
  precomputed: Set<string>,
): boolean => {
  if (!sessionId) return false;
  if (precomputed.has(props.node.session.id)) return true;
  return nodeContainsSessionId(props.node, sessionId);
};

const hasSetMembershipChangeInNode = (
  prevNode: SessionNode,
  nextNode: SessionNode,
  prevSet: ReadonlySet<string>,
  nextSet: ReadonlySet<string>,
  getKey: (node: SessionNode) => string,
): boolean => {
  if (prevNode.session.id !== nextNode.session.id) return true;
  const key = getKey(prevNode);
  if (prevSet.has(key) !== nextSet.has(key)) return true;
  if (prevNode.children.length !== nextNode.children.length) return true;
  for (let i = 0; i < prevNode.children.length; i += 1) {
    if (hasSetMembershipChangeInNode(prevNode.children[i], nextNode.children[i], prevSet, nextSet, getKey)) {
      return true;
    }
  }
  return false;
};

const hasResolvedSessionChangeInNode = (
  prevNode: SessionNode,
  nextNode: SessionNode,
  prevLiveSessionById: Map<string, Session>,
  nextLiveSessionById: Map<string, Session>,
): boolean => {
  if (prevNode.session.id !== nextNode.session.id) return true;
  const sessionId = prevNode.session.id;
  const prevSession = prevLiveSessionById.get(sessionId) ?? prevNode.session;
  const nextSession = nextLiveSessionById.get(sessionId) ?? nextNode.session;
  if (prevSession !== nextSession
    && resolvedSessionRenderKey(prevSession) !== resolvedSessionRenderKey(nextSession)) {
    return true;
  }
  if (prevNode.children.length !== nextNode.children.length) return true;
  for (let i = 0; i < prevNode.children.length; i += 1) {
    if (hasResolvedSessionChangeInNode(prevNode.children[i], nextNode.children[i], prevLiveSessionById, nextLiveSessionById)) {
      return true;
    }
  }
  return false;
};

const hasExpansionMembershipChange = (prev: Props, next: Props): boolean => {
  if (prev.hasSessionSearchQuery || next.hasSessionSearchQuery) return false;
  const prevBucketTag = prev.archivedBucket ? 'archived' : 'active';
  const nextBucketTag = next.archivedBucket ? 'archived' : 'active';
  return hasSetMembershipChangeInNode(
    prev.node,
    next.node,
    prev.expandedParents,
    next.expandedParents,
    (node) => `${prev.renderContext ?? 'project'}:${prevBucketTag}:${node.session.id}`,
  ) || hasSetMembershipChangeInNode(
    prev.node,
    next.node,
    prev.expandedParents,
    next.expandedParents,
    (node) => `${next.renderContext ?? 'project'}:${nextBucketTag}:${node.session.id}`,
  );
};

const areSessionNodeItemPropsEqual = (prev: Props, next: Props): boolean => {
  if (prev.node.session.id !== next.node.session.id) return false;
  if (prev.depth !== next.depth) return false;
  if (prev.groupDirectory !== next.groupDirectory) return false;
  if (prev.projectId !== next.projectId) return false;
  if (prev.archivedBucket !== next.archivedBucket) return false;
  if ((prev.renderContext ?? 'project') !== (next.renderContext ?? 'project')) return false;
  if (prev.mobileVariant !== next.mobileVariant) return false;
  if (prev.alwaysShowActions !== next.alwaysShowActions) return false;
  if (prev.hasSessionSearchQuery !== next.hasSessionSearchQuery) return false;
  if (prev.normalizedSessionSearchQuery !== next.normalizedSessionSearchQuery) return false;
  if (prev.notifyOnSubtasks !== next.notifyOnSubtasks) return false;
  if (prev.nodeStructureKey !== next.nodeStructureKey) return false;
  if ((prev.node.session as Session & { hasChildren?: boolean }).hasChildren
    !== (next.node.session as Session & { hasChildren?: boolean }).hasChildren) return false;
  if (getNodeSessionDirectory(prev.node) !== getNodeSessionDirectory(next.node)) return false;
  if ((prev.node.worktree?.path ?? null) !== (next.node.worktree?.path ?? null)) return false;
  if ((prev.node.worktree?.branch ?? null) !== (next.node.worktree?.branch ?? null)) return false;
  if ((prev.node.worktree?.name ?? null) !== (next.node.worktree?.name ?? null)) return false;
  if ((prev.node.worktree?.label ?? null) !== (next.node.worktree?.label ?? null)) return false;
  if (!isSecondaryMetaEqual(prev.secondaryMeta, next.secondaryMeta)) return false;

  if (prev.liveSessionById !== next.liveSessionById
    && hasResolvedSessionChangeInNode(prev.node, next.node, prev.liveSessionById, next.liveSessionById)) {
    return false;
  }

  if (prev.pinnedSessionIds !== next.pinnedSessionIds
    && hasSetMembershipChangeInNode(prev.node, next.node, prev.pinnedSessionIds, next.pinnedSessionIds, (node) => node.session.id)) {
    return false;
  }

  if (prev.settledSessionIds !== next.settledSessionIds
    && prev.settledSessionIds?.has(prev.node.session.id) !== next.settledSessionIds?.has(next.node.session.id)) {
    return false;
  }
  if (prev.setSessionSettled !== next.setSessionSettled) return false;

  if (prev.expandedParents !== next.expandedParents && hasExpansionMembershipChange(prev, next)) {
    return false;
  }

  if (prev.currentSessionId !== next.currentSessionId
    && (
      subtreeContainsSession(prev, prev.currentSessionId, prev.subtreeContainsActive)
      || subtreeContainsSession(next, next.currentSessionId, next.subtreeContainsActive)
    )) {
    return false;
  }

  if (prev.editingId !== next.editingId
    && (
      subtreeContainsSession(prev, prev.editingId, prev.subtreeContainsEditing)
      || subtreeContainsSession(next, next.editingId, next.subtreeContainsEditing)
    )) {
    return false;
  }

  if (prev.editTitle !== next.editTitle
    && (
      subtreeContainsSession(prev, prev.editingId, prev.subtreeContainsEditing)
      || subtreeContainsSession(next, next.editingId, next.subtreeContainsEditing)
    )) {
    return false;
  }

  if (prev.copiedSessionId !== next.copiedSessionId
    && (
      nodeContainsSessionId(prev.node, prev.copiedSessionId)
      || nodeContainsSessionId(next.node, next.copiedSessionId)
    )) {
    return false;
  }

  if (prev.openSidebarMenuKey !== next.openSidebarMenuKey) {
    const prevMenuSessionId = getRelevantMenuSessionId(prev);
    const nextMenuSessionId = getRelevantMenuSessionId(next);
    if (nodeContainsSessionId(prev.node, prevMenuSessionId) || nodeContainsSessionId(next.node, nextMenuSessionId)) {
      return false;
    }
  }

  if (prev.renamingFolderId !== next.renamingFolderId) {
    const prevMenuSessionId = getRelevantMenuSessionId(prev);
    const nextMenuSessionId = getRelevantMenuSessionId(next);
    if (nodeContainsSessionId(prev.node, prevMenuSessionId) || nodeContainsSessionId(next.node, nextMenuSessionId)) {
      return false;
    }
  }

  return prev.setEditingId === next.setEditingId
    && prev.setEditTitle === next.setEditTitle
    && prev.handleSaveEdit === next.handleSaveEdit
    && prev.handleCancelEdit === next.handleCancelEdit
    && prev.toggleParent === next.toggleParent
    && prev.handleSessionSelect === next.handleSessionSelect
    && prev.handleSessionDoubleClick === next.handleSessionDoubleClick
    && prev.togglePinnedSession === next.togglePinnedSession
    && prev.handleShareSession === next.handleShareSession
    && prev.handleCopyShareUrl === next.handleCopyShareUrl
    && prev.handleUnshareSession === next.handleUnshareSession
    && prev.setOpenSidebarMenuKey === next.setOpenSidebarMenuKey
    && prev.getFoldersForScope === next.getFoldersForScope
    && prev.getSessionFolderId === next.getSessionFolderId
    && prev.removeSessionFromFolder === next.removeSessionFromFolder
    && prev.addSessionToFolder === next.addSessionToFolder
    && prev.createFolderAndStartRename === next.createFolderAndStartRename
    && prev.handleDeleteSession === next.handleDeleteSession
    && prev.renderSessionNode === next.renderSessionNode;
};

export const SessionNodeItem = React.memo(SessionNodeItemComponent, areSessionNodeItemPropsEqual);
