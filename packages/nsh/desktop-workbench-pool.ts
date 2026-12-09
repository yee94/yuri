import type { DesktopContextTab } from './desktop-state';

/** Maximum number of inactive diff/file workbench tabs retained warm per window. */
export const DESKTOP_RETAINED_WORKBENCH_INACTIVE_MAX = 3;

export type DesktopRetainedWorkbenchTabPoolState = Readonly<{
  /** Stable-order list rendered by `<Each>` so warm hits never reorder native sibling views. */
  rendered: readonly DesktopContextTab[];
  /** LRU order of retained inactive tab IDs (oldest first, most recently used last). */
  inactiveLruIds: readonly string[];
}>;

export const EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL: DesktopRetainedWorkbenchTabPoolState = Object.freeze({
  rendered: Object.freeze([]),
  inactiveLruIds: Object.freeze([]),
});

export function isRetainableDesktopWorkbenchTab(tab: DesktopContextTab): boolean {
  return tab.kind === 'diff' || tab.kind === 'file';
}

function sameTabList(
  left: readonly DesktopContextTab[],
  right: readonly DesktopContextTab[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Reconciles the bounded LRU pool of mounted `DesktopWorkbench` tab subtrees.
 *
 * - Every tab currently open in `currentTabs` stays mounted and updated in place.
 * - Previously visited `diff` / `file` tabs from other sessions remain mounted in a
 *   bounded inactive LRU pool (hidden via `display: 'none'`) so switching between
 *   sessions with different open diffs/files does not destroy and re-parse native
 *   `DiffView` / `Editor` subtrees on every switch.
 * - Non-retainable tabs (`browser`, `chat`, `btw`, `context`) unmount immediately when
 *   no longer in `currentTabs` so WebViews and live streams are never held in background.
 * - `rendered` order is stable (sorted by `id`) so `<Each>` never reorders native siblings.
 */
export function reconcileDesktopRetainedWorkbenchTabs(
  current: DesktopRetainedWorkbenchTabPoolState,
  currentTabs: readonly DesktopContextTab[],
  activeTabId: string | null,
  maxInactive = DESKTOP_RETAINED_WORKBENCH_INACTIVE_MAX,
): DesktopRetainedWorkbenchTabPoolState {
  const limit = Math.max(0, Math.floor(maxInactive));
  const currentById = new Map<string, DesktopContextTab>();
  for (const tab of currentTabs) {
    currentById.set(tab.id, tab);
  }

  const nextById = new Map<string, DesktopContextTab>();
  for (const tab of currentTabs) {
    nextById.set(tab.id, tab);
  }

  // Carry over previously mounted retainable tabs that are not in the new session's tabs.
  const newlyInactiveIds: string[] = [];
  const prevInactiveSet = new Set(current.inactiveLruIds);
  for (const tab of current.rendered) {
    if (currentById.has(tab.id)) continue;
    if (!isRetainableDesktopWorkbenchTab(tab)) continue;
    nextById.set(tab.id, tab);
    if (!prevInactiveSet.has(tab.id)) {
      newlyInactiveIds.push(tab.id);
    }
  }

  // Keep existing LRU order for older inactive tabs, then append tabs that just moved to background.
  const combinedInactive = [
    ...current.inactiveLruIds.filter(id => nextById.has(id) && !currentById.has(id)),
    ...newlyInactiveIds,
  ];

  // If the previously active tab just moved to inactive, ensure it is most-recently-used.
  if (activeTabId && !currentById.has(activeTabId) && nextById.has(activeTabId)) {
    const idx = combinedInactive.indexOf(activeTabId);
    if (idx >= 0 && idx !== combinedInactive.length - 1) {
      combinedInactive.splice(idx, 1);
      combinedInactive.push(activeTabId);
    }
  }

  while (combinedInactive.length > limit) {
    const evictedId = combinedInactive.shift();
    if (evictedId !== undefined) nextById.delete(evictedId);
  }

  const nextRendered = [...nextById.values()].sort((a, b) => a.id.localeCompare(b.id));
  if (sameTabList(current.rendered, nextRendered) && sameStringList(current.inactiveLruIds, combinedInactive)) {
    return current;
  }

  return {
    rendered: nextRendered,
    inactiveLruIds: combinedInactive,
  };
}

/** Immediately evicts an explicitly closed tab from the warm pool so its native subtree unmounts. */
export function evictDesktopRetainedWorkbenchTab(
  current: DesktopRetainedWorkbenchTabPoolState,
  tabId: string,
): DesktopRetainedWorkbenchTabPoolState {
  if (!tabId) return current;
  const hadRendered = current.rendered.some(tab => tab.id === tabId);
  const hadInactive = current.inactiveLruIds.includes(tabId);
  if (!hadRendered && !hadInactive) return current;
  return {
    rendered: current.rendered.filter(tab => tab.id !== tabId),
    inactiveLruIds: current.inactiveLruIds.filter(id => id !== tabId),
  };
}
