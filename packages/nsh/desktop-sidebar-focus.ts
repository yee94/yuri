import type { ListRef, ScrollRef, ViewRef } from 'nsh';
import {
  PINNED_SESSION_ORDER_SCOPE,
  resolveAdjacentSessionReorder,
  TASK_SESSION_ORDER_SCOPE,
} from './session-order';

/**
 * Near-edge breathing room (px) for desktop sidebar focus scrolling.
 * Rows comfortably inside `[viewportTop + margin, viewportBottom - margin]` keep the
 * user's scroll position untouched; rows approaching or crossing an edge are nudged
 * minimally just inside that nearer edge instead of jumping toward the viewport center.
 */
export const SIDEBAR_FOCUS_EDGE_MARGIN_PX = 24;

export type DesktopSidebarFocusScope = 'pinned' | 'project';

export type DesktopSidebarFocusEntry = Readonly<{
  key: string;
  exiting?: boolean;
}>;

export type DesktopSidebarProjectGroupRef = Readonly<{
  project: Readonly<{ id: string }>;
  allSessions: ReadonlyArray<Readonly<{ id: string }>>;
}>;

export type DesktopSidebarFocusPlan =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'expand-project'; projectId: string; requiredVisibleCount: number }>
  | Readonly<{ kind: 'scroll-main'; key: string; index: number }>
  | Readonly<{ kind: 'scroll-settled'; key: string; index: number }>;

export type DesktopSidebarNavigableItem<T extends Readonly<{ id: string }>> = Readonly<{
  kind: string;
  session?: T;
}>;

/**
 * Collects all logically visible sidebar sessions in visual top-to-bottom order
 * (pinned, visible project/task rows, and open settled tasks), deduplicated by ID
 * without the 9-slot Mod+1..9 cap.
 */
export function collectDesktopSidebarNavigableSessions<T extends Readonly<{ id: string }>>(input: {
  items: readonly DesktopSidebarNavigableItem<T>[];
  view: 'projects' | 'tasks';
  settledShelfOpen: boolean;
  settledSessions: readonly T[];
  keyOf?: (session: T) => string;
}): T[] {
  const result: T[] = [];
  const seen = new Set<string>();
  const keyOf = input.keyOf ?? ((session: T) => session.id);
  const push = (session: T | undefined) => {
    if (!session) return;
    const key = keyOf(session);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(session);
  };
  for (const item of input.items) {
    if (item.kind === 'project-session' || item.kind === 'task-card') {
      push(item.session);
    }
  }
  if (input.view === 'tasks' && input.settledShelfOpen) {
    for (const session of input.settledSessions) {
      push(session);
    }
  }
  return result;
}

/**
 * Steps to the adjacent session in the full ordered list, wrapping only at the true
 * start/end of all logically visible sessions.
 */
export function resolveDesktopAdjacentSession<T extends Readonly<{ id: string }>>(
  sessions: readonly T[],
  activeSessionKey: string | null,
  delta: -1 | 1,
  keyOf: (session: T) => string = s => s.id,
): T | null {
  if (sessions.length === 0) return null;
  const currentIdx = activeSessionKey ? sessions.findIndex(s => keyOf(s) === activeSessionKey) : -1;
  const nextIdx =
    currentIdx < 0
      ? delta > 0
        ? 0
        : sessions.length - 1
      : (currentIdx + delta + sessions.length) % sessions.length;
  return sessions[nextIdx] ?? null;
}

export type DesktopSidebarReorderItem = Readonly<{
  kind: string;
  key: string;
  sessionId?: string;
  dragScope?: string;
}>;

export type DesktopSidebarSessionReorderTarget =
  | Readonly<{
      scopeKind: 'pinned';
      rowKey: string;
      visibleIds: readonly string[];
      activeId: string;
      overId: string;
    }>
  | Readonly<{
      scopeKind: 'tasks';
      rowKey: string;
      visibleIds: readonly string[];
      activeId: string;
      overId: string;
    }>
  | Readonly<{
      scopeKind: 'project';
      projectId: string;
      rowKey: string;
      visibleIds: readonly string[];
      activeId: string;
      overId: string;
    }>;

/**
 * Resolves the owning reorder scope and adjacent swap target for moving the focused
 * session up (`-1`) or down (`1`) in the desktop sidebar. Matches `resolveDesktopSidebarFocusPlan`
 * scope precedence and stops at the owning scope's boundary without falling through to another scope.
 */
export function resolveDesktopSidebarSessionReorderTarget(input: {
  view: 'projects' | 'tasks';
  activeSessionId: string | null;
  preferredScope?: DesktopSidebarFocusScope | null;
  items: readonly DesktopSidebarReorderItem[];
  delta: -1 | 1;
}): DesktopSidebarSessionReorderTarget | null {
  const { view, activeSessionId, preferredScope, items, delta } = input;
  if (!activeSessionId) return null;

  const pinKey = `pin:${activeSessionId}`;
  const hasPinnedRow = items.some(
    item =>
      (item.kind === 'project-session' || item.kind === 'task-card') &&
      item.dragScope === PINNED_SESSION_ORDER_SCOPE &&
      item.key === pinKey,
  );

  const buildPinnedTarget = (): DesktopSidebarSessionReorderTarget | null => {
    const visibleIds = items
      .filter(
        item =>
          (item.kind === 'project-session' || item.kind === 'task-card') &&
          item.dragScope === PINNED_SESSION_ORDER_SCOPE &&
          Boolean(item.sessionId),
      )
      .map(item => item.sessionId!);
    const step = resolveAdjacentSessionReorder(visibleIds, activeSessionId, delta);
    if (!step) return null;
    return { scopeKind: 'pinned', rowKey: pinKey, ...step };
  };

  if (view === 'tasks') {
    if (hasPinnedRow) return buildPinnedTarget();
    const taskKey = `task:${activeSessionId}`;
    const hasTaskRow = items.some(
      item => item.kind === 'task-card' && item.dragScope === TASK_SESSION_ORDER_SCOPE && item.key === taskKey,
    );
    if (!hasTaskRow) return null;
    const visibleIds = items
      .filter(
        item =>
          item.kind === 'task-card' &&
          item.dragScope === TASK_SESSION_ORDER_SCOPE &&
          Boolean(item.sessionId),
      )
      .map(item => item.sessionId!);
    const step = resolveAdjacentSessionReorder(visibleIds, activeSessionId, delta);
    if (!step) return null;
    return { scopeKind: 'tasks', rowKey: taskKey, ...step };
  }

  if (preferredScope !== 'project' && hasPinnedRow) {
    return buildPinnedTarget();
  }

  const sesKey = `ses:${activeSessionId}`;
  const projectRow = items.find(
    item => item.kind === 'project-session' && item.key === sesKey && item.dragScope?.startsWith('project:'),
  );
  if (projectRow?.dragScope) {
    const scopeId = projectRow.dragScope;
    const projectId = scopeId.slice('project:'.length);
    const visibleIds = items
      .filter(
        item =>
          item.kind === 'project-session' &&
          item.dragScope === scopeId &&
          Boolean(item.sessionId),
      )
      .map(item => item.sessionId!);
    const step = resolveAdjacentSessionReorder(visibleIds, activeSessionId, delta);
    if (!step) return null;
    return { scopeKind: 'project', projectId, rowKey: sesKey, ...step };
  }

  if (hasPinnedRow) return buildPinnedTarget();
  return null;
}

export type RemoteSidebarFocusPlan =
  | Readonly<{ kind: 'none' }>
  | Readonly<{
      kind: 'reveal-ancestors';
      openSection: boolean;
      expandProjectKey: string | null;
      requiredVisibleCount: number | null;
    }>
  | Readonly<{ kind: 'scroll'; rowKey: string }>;

const MIN_SCROLL_DELTA_PX = 1;
const DEFAULT_VISIBLE_LIMIT = 5;

function findActiveEntryIndex(entries: readonly DesktopSidebarFocusEntry[], key: string): number {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry && !entry.exiting && entry.key === key) return i;
  }
  return -1;
}

export type SidebarRowEdgeScroll = Readonly<{
  edge: 'top' | 'bottom';
  viewPosition: 0 | 1;
  viewOffset: number;
  delta: number;
}>;

/**
 * Clamp near-edge breathing margin so top and bottom thresholds never overlap,
 * even in compact viewports such as a 1-2 row Settled shelf.
 */
export function resolveSidebarEdgeMargin(
  viewportHeight: number,
  rowHeight: number,
  edgeMargin = SIDEBAR_FOCUS_EDGE_MARGIN_PX,
): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return 0;
  if (!Number.isFinite(edgeMargin) || edgeMargin <= 0) return 0;
  const safeRowHeight = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : 0;
  return Math.min(edgeMargin, Math.max(0, (viewportHeight - safeRowHeight) / 2));
}

/**
 * Returns whether the row is fully inside the viewport bounds (optionally inset by `edgeMargin`).
 */
export function isRowFullyVisibleInViewport(
  viewport: Readonly<{ top: number; height: number }>,
  row: Readonly<{ top: number; height: number }>,
  edgeMargin = 0,
): boolean {
  if (!Number.isFinite(viewport.height) || viewport.height <= 0) return false;
  if (!Number.isFinite(row.height) || row.height <= 0) return false;
  const margin = resolveSidebarEdgeMargin(viewport.height, row.height, edgeMargin);
  const viewportBottom = viewport.top + viewport.height;
  const rowBottom = row.top + row.height;
  return row.top >= viewport.top + margin && rowBottom <= viewportBottom - margin;
}

/**
 * Compute minimal near-edge scroll adjustment for a sidebar row.
 * Returns `null` when the row is already comfortably inside the viewport so the
 * user's scroll position stays untouched; otherwise returns the minimal top- or
 * bottom-edge alignment instead of jumping the row toward the viewport center.
 */
export function resolveSidebarRowEdgeScroll(
  viewport: Readonly<{ top: number; height: number }>,
  row: Readonly<{ top: number; height: number }>,
  edgeMargin = SIDEBAR_FOCUS_EDGE_MARGIN_PX,
): SidebarRowEdgeScroll | null {
  if (!Number.isFinite(viewport.height) || viewport.height <= 0) return null;
  if (!Number.isFinite(row.height) || row.height <= 0) return null;
  const viewportBottom = viewport.top + viewport.height;
  const rowBottom = row.top + row.height;

  if (row.height >= viewport.height) {
    if (row.top <= viewport.top && rowBottom >= viewportBottom) return null;
    const delta = row.top - viewport.top;
    if (Math.abs(delta) < MIN_SCROLL_DELTA_PX) return null;
    return { edge: 'top', viewPosition: 0, viewOffset: 0, delta };
  }

  const margin = resolveSidebarEdgeMargin(viewport.height, row.height, edgeMargin);
  const topThreshold = viewport.top + margin;
  if (row.top < topThreshold) {
    const delta = row.top - topThreshold;
    if (Math.abs(delta) < MIN_SCROLL_DELTA_PX) return null;
    return { edge: 'top', viewPosition: 0, viewOffset: margin, delta };
  }

  const bottomThreshold = viewportBottom - margin;
  if (rowBottom > bottomThreshold) {
    const delta = rowBottom - bottomThreshold;
    if (Math.abs(delta) < MIN_SCROLL_DELTA_PX) return null;
    return { edge: 'bottom', viewPosition: 1, viewOffset: -margin, delta };
  }

  return null;
}

/**
 * Resolve how the desktop sidebar should reveal the active session or draft project
 * across Projects and Tasks views (aligned with Electron `SessionSidebar` & `SidebarProjectsList`).
 */
export function resolveDesktopSidebarFocusPlan(input: {
  view: 'projects' | 'tasks';
  activeSessionId: string | null;
  draftProjectId: string | null;
  preferredScope?: DesktopSidebarFocusScope | null;
  allowAncestorExpand: boolean;
  entries: readonly DesktopSidebarFocusEntry[];
  settledShelfOpen: boolean;
  settledEntries: readonly DesktopSidebarFocusEntry[];
  projectGroups: readonly DesktopSidebarProjectGroupRef[];
  collapsedProjects: ReadonlySet<string>;
  projectVisibleLimits: Readonly<Record<string, number>>;
  defaultVisibleLimit?: number;
}): DesktopSidebarFocusPlan {
  const defaultLimit = input.defaultVisibleLimit ?? DEFAULT_VISIBLE_LIMIT;

  if (input.activeSessionId) {
    const sessionId = input.activeSessionId;
    const pinKey = `pin:${sessionId}`;

    if (input.view === 'tasks') {
      const taskKey = `task:${sessionId}`;
      const taskIdx = findActiveEntryIndex(input.entries, taskKey);
      if (taskIdx >= 0) return { kind: 'scroll-main', key: taskKey, index: taskIdx };

      const pinIdx = findActiveEntryIndex(input.entries, pinKey);
      if (pinIdx >= 0) return { kind: 'scroll-main', key: pinKey, index: pinIdx };

      // Switching to Tasks never opens a closed Settled shelf; only scroll when already open.
      if (input.settledShelfOpen) {
        const settledKey = `settled:${sessionId}`;
        const settledIdx = findActiveEntryIndex(input.settledEntries, settledKey);
        if (settledIdx >= 0) return { kind: 'scroll-settled', key: settledKey, index: settledIdx };
      }
      return { kind: 'none' };
    }

    if (input.preferredScope !== 'project') {
      const pinIdx = findActiveEntryIndex(input.entries, pinKey);
      if (pinIdx >= 0) return { kind: 'scroll-main', key: pinKey, index: pinIdx };
    }

    const sesKey = `ses:${sessionId}`;
    const sesIdx = findActiveEntryIndex(input.entries, sesKey);
    if (sesIdx >= 0) return { kind: 'scroll-main', key: sesKey, index: sesIdx };

    if (input.allowAncestorExpand) {
      for (const group of input.projectGroups) {
        const sessionIdx = group.allSessions.findIndex(s => s.id === sessionId);
        if (sessionIdx < 0) continue;
        const collapsed = input.collapsedProjects.has(group.project.id);
        const currentLimit = input.projectVisibleLimits[group.project.id] ?? defaultLimit;
        if (collapsed || sessionIdx >= currentLimit) {
          return {
            kind: 'expand-project',
            projectId: group.project.id,
            requiredVisibleCount: Math.max(currentLimit, sessionIdx + 1),
          };
        }
        break;
      }
    }

    const pinIdx = findActiveEntryIndex(input.entries, pinKey);
    if (pinIdx >= 0) return { kind: 'scroll-main', key: pinKey, index: pinIdx };
    return { kind: 'none' };
  }

  // New session draft project reveal (Projects view only; never expands collapsed projects).
  if (input.view === 'projects' && input.draftProjectId) {
    const projectKey = `proj:${input.draftProjectId}`;
    const projectIdx = findActiveEntryIndex(input.entries, projectKey);
    if (projectIdx >= 0) return { kind: 'scroll-main', key: projectKey, index: projectIdx };
  }

  return { kind: 'none' };
}

/**
 * Resolve ancestor reveal & target row key for a focused remote session inside
 * `DesktopSidebarRemoteSection`.
 */
export function resolveRemoteSidebarFocusPlan(input: {
  view: 'projects' | 'tasks';
  sectionOpen: boolean;
  allowAncestorExpand: boolean;
  activeSessionKey: string | null;
  activeProjectKey: string | null;
  sessionIndexInProject: number;
  projectCollapsed: boolean;
  currentVisibleLimit: number;
  hasTaskRow: boolean;
}): RemoteSidebarFocusPlan {
  if (!input.activeSessionKey) return { kind: 'none' };

  if (input.view === 'tasks') {
    if (!input.hasTaskRow) return { kind: 'none' };
    if (!input.sectionOpen) {
      if (!input.allowAncestorExpand) return { kind: 'none' };
      return {
        kind: 'reveal-ancestors',
        openSection: true,
        expandProjectKey: null,
        requiredVisibleCount: null,
      };
    }
    return { kind: 'scroll', rowKey: input.activeSessionKey };
  }

  if (!input.activeProjectKey || input.sessionIndexInProject < 0) return { kind: 'none' };
  const needsOpenSection = !input.sectionOpen;
  const needsExpandProject = input.projectCollapsed;
  const needsMoreVisible = input.sessionIndexInProject >= input.currentVisibleLimit;

  if (needsOpenSection || needsExpandProject || needsMoreVisible) {
    if (!input.allowAncestorExpand) return { kind: 'none' };
    return {
      kind: 'reveal-ancestors',
      openSection: needsOpenSection,
      expandProjectKey: needsExpandProject ? input.activeProjectKey : null,
      requiredVisibleCount: needsMoreVisible
        ? Math.max(input.currentVisibleLimit, input.sessionIndexInProject + 1)
        : null,
    };
  }

  return { kind: 'scroll', rowKey: input.activeSessionKey };
}

/**
 * Scroll a virtualized NSH `<List>` row minimally into view only when it is
 * approaching/crossing the top or bottom edge (or mounted offscreen).
 * Keeps the user's current scroll position untouched for interior rows and
 * aligns to the nearer edge with breathing room instead of jumping to center.
 */
export async function scrollDesktopSidebarListRowIntoView(options: {
  list: Pick<ListRef, 'measure' | 'scrollToIndex'> & Partial<Pick<ListRef, 'measureScrollPosition'>>;
  key: string;
  getRowNode: (key: string) => Pick<ViewRef, 'measure'> | null;
  resolveIndex: (key: string) => number;
  getScrollOffset?: () => number;
  getScrollMax?: () => number | null;
  edgeMargin?: number;
  animated: boolean;
  isCurrent: () => boolean;
}): Promise<boolean> {
  if (!options.isCurrent()) return false;
  const listBox = await options.list.measure().catch(() => null);
  if (!options.isCurrent() || !listBox || listBox.bounds.size.height <= 0) return false;

  let index = options.resolveIndex(options.key);
  if (index < 0) return false;

  const viewportTop = listBox.pagePosition.y;
  const viewportHeight = listBox.bounds.size.height;
  const viewportBottom = viewportTop + viewportHeight;
  const edgeMargin = options.edgeMargin ?? SIDEBAR_FOCUS_EDGE_MARGIN_PX;

  const rowNode = options.getRowNode(options.key);
  if (rowNode) {
    const rowBox = await rowNode.measure().catch(() => null);
    if (!options.isCurrent()) return false;
    if (rowBox) {
      const edgeScroll = resolveSidebarRowEdgeScroll(
        { top: viewportTop, height: viewportHeight },
        { top: rowBox.pagePosition.y, height: rowBox.bounds.size.height },
        edgeMargin,
      );
      if (!edgeScroll) return false;

      const currentOffset = options.getScrollOffset?.();
      if (
        edgeScroll.edge === 'top' &&
        rowBox.pagePosition.y >= viewportTop - 0.5 &&
        typeof currentOffset === 'number' &&
        currentOffset <= 0.5
      ) {
        return false;
      }
      const currentMax = options.getScrollMax?.();
      if (
        edgeScroll.edge === 'bottom' &&
        rowBox.pagePosition.y + rowBox.bounds.size.height <= viewportBottom + 0.5 &&
        typeof currentOffset === 'number' &&
        typeof currentMax === 'number' &&
        currentOffset >= currentMax - 0.5
      ) {
        return false;
      }

      index = options.resolveIndex(options.key);
      if (index < 0) return false;

      options.list.scrollToIndex({
        index,
        viewPosition: edgeScroll.viewPosition,
        viewOffset: edgeScroll.viewOffset,
        animated: options.animated,
      });
      return true;
    }
    index = options.resolveIndex(options.key);
    if (index < 0) return false;
  }

  // Unmounted virtualized row (offscreen): determine nearer edge from current scroll anchor.
  const scrollPos = options.list.measureScrollPosition
    ? await options.list.measureScrollPosition().catch(() => null)
    : null;
  if (!options.isCurrent()) return false;
  index = options.resolveIndex(options.key);
  if (index < 0) return false;

  const margin = Math.min(Math.max(0, edgeMargin), viewportHeight / 4);
  const isBelowViewport = scrollPos !== null && index > scrollPos.index;
  options.list.scrollToIndex({
    index,
    viewPosition: isBelowViewport ? 1 : 0,
    viewOffset: isBelowViewport ? -margin : margin,
    animated: options.animated,
  });
  return true;
}

/**
 * Scroll a row inside a non-virtualized `<Scroll>` container minimally into view
 * only when it approaches/crosses the top or bottom edge.
 */
export async function scrollDesktopSidebarScrollRowIntoView(options: {
  scroll: Pick<ScrollRef, 'measure' | 'scrollTo'>;
  row: Pick<ViewRef, 'measure'>;
  getScrollOffset: () => number;
  getScrollMax: () => number;
  edgeMargin?: number;
  animated: boolean;
  isCurrent: () => boolean;
}): Promise<boolean> {
  if (!options.isCurrent()) return false;
  const [scrollBox, rowBox] = await Promise.all([
    options.scroll.measure().catch(() => null),
    options.row.measure().catch(() => null),
  ]);
  if (!options.isCurrent() || !scrollBox || !rowBox) return false;
  const viewportHeight = scrollBox.bounds.size.height;
  if (viewportHeight <= 0 || rowBox.bounds.size.height <= 0) return false;

  const edgeScroll = resolveSidebarRowEdgeScroll(
    { top: scrollBox.pagePosition.y, height: viewportHeight },
    { top: rowBox.pagePosition.y, height: rowBox.bounds.size.height },
    options.edgeMargin,
  );
  if (!edgeScroll) return false;

  const containerScrollTop = Math.max(0, options.getScrollOffset());
  const maxScroll = Math.max(0, options.getScrollMax());
  const nextTop = Math.min(maxScroll, Math.max(0, containerScrollTop + edgeScroll.delta));
  if (Math.abs(nextTop - containerScrollTop) < MIN_SCROLL_DELTA_PX) return false;

  options.scroll.scrollTo({ y: nextTop, animated: options.animated });
  return true;
}

export type DesktopSidebarEnterRenameTarget = Readonly<{
  entityKey: string;
  rowKey: string | null;
  view: 'projects' | 'tasks';
}>;

export type DesktopSidebarEnterRenameGuardInput = Readonly<{
  target: DesktopSidebarEnterRenameTarget | null;
  alive: boolean;
  windowFocused: boolean;
  lifecycleActive: boolean;
  windowAcceptsKeys: boolean;
  sidebarOpen: boolean;
  sidebarView: 'projects' | 'tasks';
  activeMainTab: string;
  newSessionDraftOpen: boolean;
  activeChatEntityKey: string | null;
  renamingSessionId: string | null;
  sidebarSearchOpen: boolean;
  dragging: boolean;
  newFolderOpen: boolean;
  hasOpenModal: boolean;
  sessionSwitcherOpen: boolean;
  servicesMenuOpen: boolean;
  workStatusOverlayOpen: boolean;
  promptNavigatorPanelOpen: boolean;
  setupTourOpen: boolean;
  leaderPending: boolean;
  shortcutCaptureActive: boolean;
  hasNativeConfirmation: boolean;
  hasEscapeBlocker: boolean;
  terminalFocused: boolean;
  sessionVisible: boolean;
}>;

/**
 * Pure guard for Finder/Electron-style sidebar Enter-to-rename:
 * only fires for a freshly single-clicked local or online remote session in the
 * focused window when no modal, popover, search, drag, terminal, leader chord,
 * or other editing surface owns the keyboard.
 */
export function canTriggerDesktopSidebarEnterRename(
  input: DesktopSidebarEnterRenameGuardInput,
): boolean {
  const { target } = input;
  if (!target) return false;
  if (!input.alive || !input.windowFocused || !input.lifecycleActive || !input.windowAcceptsKeys) {
    return false;
  }
  if (!input.sidebarOpen || input.sidebarView !== target.view) return false;
  if (input.activeMainTab !== 'chat' || input.newSessionDraftOpen) return false;
  if (!input.activeChatEntityKey || input.activeChatEntityKey !== target.entityKey) {
    return false;
  }
  if (input.renamingSessionId || input.sidebarSearchOpen || input.dragging || input.newFolderOpen) {
    return false;
  }
  if (
    input.hasOpenModal ||
    input.sessionSwitcherOpen ||
    input.servicesMenuOpen ||
    input.workStatusOverlayOpen ||
    input.promptNavigatorPanelOpen ||
    input.setupTourOpen ||
    input.leaderPending ||
    input.shortcutCaptureActive ||
    input.hasNativeConfirmation ||
    input.hasEscapeBlocker ||
    input.terminalFocused
  ) {
    return false;
  }
  return input.sessionVisible;
}
