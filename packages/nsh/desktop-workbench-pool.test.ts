import { describe, expect, it } from 'vitest';
import type { DesktopContextTab } from './desktop-state';
import {
  DESKTOP_RETAINED_WORKBENCH_INACTIVE_MAX,
  EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL,
  evictDesktopRetainedWorkbenchTab,
  isRetainableDesktopWorkbenchTab,
  reconcileDesktopRetainedWorkbenchTabs,
} from './desktop-workbench-pool';

function diffTab(id: string): DesktopContextTab {
  return {
    id,
    kind: 'diff',
    title: `${id}.ts`,
    directory: '/repo',
    filePath: `src/${id}.ts`,
  };
}

function fileTab(id: string): DesktopContextTab {
  return {
    id,
    kind: 'file',
    title: `${id}.ts`,
    directory: '/repo',
    filePath: `src/${id}.ts`,
  };
}

function browserTab(id: string): DesktopContextTab {
  return {
    id,
    kind: 'browser',
    title: id,
    directory: '/repo',
    url: 'https://example.test',
  };
}

describe('desktop-workbench-pool', () => {
  it('retains diff and file tabs across session switches up to the bounded LRU cap', () => {
    const t1 = diffTab('diff-1');
    const t2 = diffTab('diff-2');
    const t3 = fileTab('file-3');
    const t4 = diffTab('diff-4');
    const t5 = diffTab('diff-5');

    let pool = reconcileDesktopRetainedWorkbenchTabs(
      EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL,
      [t1],
      t1.id,
    );
    expect(pool.rendered.map(t => t.id)).toEqual(['diff-1']);
    expect(pool.inactiveLruIds).toEqual([]);

    pool = reconcileDesktopRetainedWorkbenchTabs(pool, [t2], t2.id);
    pool = reconcileDesktopRetainedWorkbenchTabs(pool, [t3], t3.id);
    pool = reconcileDesktopRetainedWorkbenchTabs(pool, [t4], t4.id);
    expect(pool.inactiveLruIds).toEqual(['diff-1', 'diff-2', 'file-3']);
    expect(pool.inactiveLruIds).toHaveLength(DESKTOP_RETAINED_WORKBENCH_INACTIVE_MAX);
    // Stable ID ordering keeps native <Each> siblings from reordering.
    expect(pool.rendered.map(t => t.id)).toEqual(['diff-1', 'diff-2', 'diff-4', 'file-3']);

    // Visiting a 5th tab evicts the oldest inactive tab (diff-1).
    pool = reconcileDesktopRetainedWorkbenchTabs(pool, [t5], t5.id);
    expect(pool.inactiveLruIds).toEqual(['diff-2', 'file-3', 'diff-4']);
    expect(pool.rendered.map(t => t.id)).toEqual(['diff-2', 'diff-4', 'diff-5', 'file-3']);

    // Warm hit on diff-2 refreshes LRU without reordering rendered siblings.
    const warm = reconcileDesktopRetainedWorkbenchTabs(pool, [t2], t2.id);
    expect(warm.inactiveLruIds).toEqual(['file-3', 'diff-4', 'diff-5']);
    expect(warm.rendered.map(t => t.id)).toEqual(['diff-2', 'diff-4', 'diff-5', 'file-3']);

    // Repeated reconcile with identical state returns the exact same pool reference.
    const same = reconcileDesktopRetainedWorkbenchTabs(warm, [t2], t2.id);
    expect(same).toBe(warm);
  });

  it('evicts non-retainable tabs immediately when switching away', () => {
    const b = browserTab('browser-1');
    const d = diffTab('diff-1');
    expect(isRetainableDesktopWorkbenchTab(b)).toBe(false);
    expect(isRetainableDesktopWorkbenchTab(d)).toBe(true);

    let pool = reconcileDesktopRetainedWorkbenchTabs(
      EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL,
      [b, d],
      b.id,
    );
    expect(pool.rendered.map(t => t.id)).toEqual(['browser-1', 'diff-1']);

    pool = reconcileDesktopRetainedWorkbenchTabs(pool, [], null);
    expect(pool.rendered.map(t => t.id)).toEqual(['diff-1']);
    expect(pool.inactiveLruIds).toEqual(['diff-1']);
  });

  it('immediately removes an explicitly closed tab via evictDesktopRetainedWorkbenchTab', () => {
    const t1 = diffTab('diff-1');
    const t2 = diffTab('diff-2');
    let pool = reconcileDesktopRetainedWorkbenchTabs(
      EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL,
      [t1],
      t1.id,
    );
    pool = reconcileDesktopRetainedWorkbenchTabs(pool, [t2], t2.id);
    expect(pool.rendered.map(t => t.id)).toEqual(['diff-1', 'diff-2']);

    const evicted = evictDesktopRetainedWorkbenchTab(pool, 'diff-1');
    expect(evicted.rendered.map(t => t.id)).toEqual(['diff-2']);
    expect(evicted.inactiveLruIds).toEqual([]);

    // Unknown tab id returns the same pool reference.
    expect(evictDesktopRetainedWorkbenchTab(evicted, 'missing')).toBe(evicted);
  });
});
