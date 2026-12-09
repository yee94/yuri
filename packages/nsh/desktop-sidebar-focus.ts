import type { ListRef, ScrollRef, ViewRef } from 'nsh';
import {
  FOCUSED_SESSION_ROW_VIEWPORT_RATIO,
  getFocusedSessionRowScrollTop,
} from '../ui/src/components/session/sidebar/scrollFocusedSessionRow';
import {
  PINNED_SESSION_ORDER_SCOPE,
  resolveAdjacentSessionReorder,
  TASK_SESSION_ORDER_SCOPE,
} from './session-order';

export { FOCUSED_SESSION_ROW_VIEWPORT_RATIO };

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

  if (preferredScope === 'pinned' && hasPinnedRow) {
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

/**
 * Matches `packages/ui/src/components/session/sidebar/scrollFocusedSessionRow.ts`:
 * preserve sidebar scroll position when the row is already fully inside the viewport.
 */
export function isRowFullyVisibleInViewport(
  viewport: Readonly<{ top: number; height: number }>,
  row: Readonly<{ top: number; height: number }>,
): boolean {
  if (!Number.isFinite(viewport.height) || viewport.height <= 0) return false;
  if (!Number.isFinite(row.height) || row.height <= 0) return false;
  const viewportBottom = viewport.top + viewport.height;
  const rowBottom = row.top + row.height;
  return row.top >= viewport.top && rowBottom <= viewportBottom;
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

    if (input.preferredScope === 'pinned') {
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
 * Scroll a virtualized NSH `<List>` row to about one-third down the sidebar viewport
 * only when it is not already fully visible.
 */
export async function scrollDesktopSidebarListRowIntoView(options: {
  list: Pick<ListRef, 'measure' | 'scrollToIndex'>;
  key: string;
  getRowNode: (key: string) => Pick<ViewRef, 'measure'> | null;
  resolveIndex: (key: string) => number;
  animated: boolean;
  isCurrent: () => boolean;
}): Promise<boolean> {
  if (!options.isCurrent()) return false;
  const listBox = await options.list.measure().catch(() => null);
  if (!options.isCurrent() || !listBox || listBox.bounds.size.height <= 0) return false;

  let index = options.resolveIndex(options.key);
  if (index < 0) return false;

  const rowNode = options.getRowNode(options.key);
  if (rowNode) {
    const rowBox = await rowNode.measure().catch(() => null);
    if (!options.isCurrent()) return false;
    if (
      rowBox &&
      isRowFullyVisibleInViewport(
        { top: listBox.pagePosition.y, height: listBox.bounds.size.height },
        { top: rowBox.pagePosition.y, height: rowBox.bounds.size.height },
      )
    ) {
      return false;
    }
    index = options.resolveIndex(options.key);
    if (index < 0) return false;
  }

  options.list.scrollToIndex({
    index,
    viewPosition: FOCUSED_SESSION_ROW_VIEWPORT_RATIO,
    animated: options.animated,
  });
  return true;
}

/**
 * Scroll a row inside a non-virtualized `<Scroll>` container (e.g. remote projects section)
 * to about one-third down the viewport only when it is clipped or out of view.
 */
export async function scrollDesktopSidebarScrollRowIntoView(options: {
  scroll: Pick<ScrollRef, 'measure' | 'scrollTo'>;
  row: Pick<ViewRef, 'measure'>;
  getScrollOffset: () => number;
  getScrollMax: () => number;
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

  if (
    isRowFullyVisibleInViewport(
      { top: scrollBox.pagePosition.y, height: viewportHeight },
      { top: rowBox.pagePosition.y, height: rowBox.bounds.size.height },
    )
  ) {
    return false;
  }

  const containerScrollTop = Math.max(0, options.getScrollOffset());
  const containerScrollHeight = viewportHeight + Math.max(0, options.getScrollMax());
  const nextTop = getFocusedSessionRowScrollTop({
    containerScrollTop,
    containerClientHeight: viewportHeight,
    containerScrollHeight,
    rowOffsetFromViewportTop: rowBox.pagePosition.y - scrollBox.pagePosition.y,
  });
  if (Math.abs(nextTop - containerScrollTop) < MIN_SCROLL_DELTA_PX) return false;

  options.scroll.scrollTo({ y: nextTop, animated: options.animated });
  return true;
}
