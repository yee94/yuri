import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';

const signalRuntime = vi.hoisted(() => ({ current: null as ReturnType<typeof createTestNshRuntime> | null }));

vi.mock('nsh', () => ({
  batch: (fn: () => void) => signalRuntime.current!.batch(fn),
  signal: <T>(initial: T) => signalRuntime.current!.signal(initial),
  untracked: <T>(fn: () => T) => signalRuntime.current!.untracked(fn),
}));

import {
  buildSessionReorderMutation,
  orderPinnedSessions,
  orderScopedSessions,
  orderTaskSessions,
  parseSessionOrderSnapshot,
  PINNED_SESSION_ORDER_SCOPE,
  resolveAdjacentSessionReorder,
  TASK_SESSION_ORDER_SCOPE,
} from './session-order';
import { createDesktopSidebarDrag } from './desktop-sidebar-drag';
import type { GestureResponderEvent, ListRef, ViewRef } from 'nsh';

const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const makeMouseEvent = (y: number, x = 24, count = 1): GestureResponderEvent =>
  ({
    identifier: 1,
    locationX: x,
    locationY: y,
    pageX: x,
    pageY: y,
    target: 1,
    timestamp: Date.now(),
    pointerType: 'mouse',
    pressure: count > 0 ? 0.5 : 0,
    tiltX: 0,
    tiltY: 0,
    eraser: false,
    barrel: false,
    coalesced: [],
    modifiers: { control: false, alt: false, shift: false, platform: false },
    touches: Array.from({ length: count }, (_, i) => ({ identifier: i + 1 })),
    changedTouches: [{ identifier: 1 }],
    stopPropagation() {},
  }) as unknown as GestureResponderEvent;

beforeEach(() => {
  signalRuntime.current = createTestNshRuntime();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('session-order (Electron parity)', () => {
  it('validates session order snapshots strictly', () => {
    expect(
      parseSessionOrderSnapshot({
        revision: 3,
        sessionOrderByScope: { '/repo': ['s2', 's1'] },
        sessionOrderActivityByScope: { '/repo': { s1: 100, s2: 200 } },
      }),
    ).toEqual({
      revision: 3,
      sessionOrderByScope: { '/repo': ['s2', 's1'] },
      sessionOrderActivityByScope: { '/repo': { s1: 100, s2: 200 } },
    });

    expect(() => parseSessionOrderSnapshot({ revision: -1, sessionOrderByScope: {}, sessionOrderActivityByScope: {} })).toThrow();
    expect(() => parseSessionOrderSnapshot({ revision: 0, sessionOrderByScope: [], sessionOrderActivityByScope: {} })).toThrow();
    expect(() =>
      parseSessionOrderSnapshot({
        revision: 1,
        sessionOrderByScope: { '/repo': [123] },
        sessionOrderActivityByScope: {},
      }),
    ).toThrow();
    expect(() =>
      parseSessionOrderSnapshot({
        revision: 1,
        sessionOrderByScope: {},
        sessionOrderActivityByScope: { '/repo': { s1: Number.NaN } },
      }),
    ).toThrow();
  });

  it('orders pinned sessions by manual __pinned__ rank and falls back to activity desc then created desc', () => {
    const sessions = [
      { id: 'a', updated: 500, created: 100 },
      { id: 'b', updated: 200, created: 300 },
      { id: 'c', updated: 900, created: 200 },
      { id: 'd', updated: 500, created: 400 },
    ];
    expect(orderPinnedSessions(sessions, null).map(s => s.id)).toEqual(['c', 'd', 'a', 'b']);
    expect(
      orderPinnedSessions(sessions, {
        revision: 2,
        sessionOrderByScope: { [PINNED_SESSION_ORDER_SCOPE]: ['a', 'c'] },
        sessionOrderActivityByScope: {},
      }).map(s => s.id),
    ).toEqual(['a', 'c', 'd', 'b']);
  });

  it('keeps pinned sessions ahead of unpinned sessions in project scopes even with manual order and activity bumps', () => {
    const sessions = [
      { id: 'pin-old', updated: 100 },
      { id: 'pin-active', updated: 250 },
      { id: 'u1', updated: 500 },
      { id: 'u2', updated: 400 },
      { id: 'u3', updated: 900 },
    ];
    const snapshot = {
      revision: 3,
      sessionOrderByScope: { '/repo': ['u2', 'u1', 'pin-old', 'pin-active'] },
      sessionOrderActivityByScope: {
        '/repo': { u1: 500, u2: 400, 'pin-old': 100, 'pin-active': 250 },
      },
    };
    const ordered = orderScopedSessions(sessions, '/repo', snapshot, undefined, {
      pinnedIds: new Set(['pin-old', 'pin-active']),
    });
    // Pinned sessions stay first (honoring their manual order), while bumped/new u3 only tops unpinned rows.
    expect(ordered.map(s => s.id)).toEqual(['pin-old', 'pin-active', 'u3', 'u2', 'u1']);
  });

  it('keeps manual project session order and promotes only sessions whose activity advanced past baseline', () => {
    const base = [
      { id: 's1', updated: 300 },
      { id: 's2', updated: 200 },
      { id: 's3', updated: 100 },
      { id: 's4', updated: 50 },
    ];
    const snapshot = {
      revision: 1,
      sessionOrderByScope: { '/repo': ['s3', 's1', 's2', 's4'] },
      sessionOrderActivityByScope: { '/repo': { s1: 300, s2: 200, s3: 100, s4: 50 } },
    };

    // Unchanged activity preserves manual order.
    expect(orderScopedSessions(base, '/repo', snapshot).map(s => s.id)).toEqual(['s3', 's1', 's2', 's4']);

    // Activity advance on s2 promotes only s2 to top; s3, s1, s4 keep manual relative order.
    const updated = [
      { id: 's1', updated: 300 },
      { id: 's2', updated: 450 },
      { id: 's3', updated: 100 },
      { id: 's4', updated: 50 },
    ];
    expect(orderScopedSessions(updated, '/repo', snapshot).map(s => s.id)).toEqual(['s2', 's3', 's1', 's4']);

    // New unseen session promotes above stable rows while folded saved rows stay unbumped.
    const withNew = [...base, { id: 's5', updated: 400 }];
    expect(orderScopedSessions(withNew, '/repo', snapshot).map(s => s.id)).toEqual(['s5', 's3', 's1', 's2', 's4']);

    // Older unseen sessions loaded asynchronously (e.g. remote SSH sessions from days ago)
    // must NOT jump ahead of newer saved rows; they merge by activity while keeping saved order.
    const withOlderRemote = [
      ...base,
      { id: 'remote-mid', updated: 150 },
      { id: 'remote-old', updated: 20 },
    ];
    expect(orderScopedSessions(withOlderRemote, '/repo', snapshot).map(s => s.id)).toEqual([
      's3',
      's1',
      's2',
      'remote-mid',
      's4',
      'remote-old',
    ]);
  });

  it('builds visible-subset reorder payloads preserving hidden ranks and empty activity for __pinned__', () => {
    const pinnedMutation = buildSessionReorderMutation({
      snapshot: {
        revision: 4,
        sessionOrderByScope: { [PINNED_SESSION_ORDER_SCOPE]: ['p1', 'p2', 'p3'] },
        sessionOrderActivityByScope: {},
      },
      scopeKey: PINNED_SESSION_ORDER_SCOPE,
      visibleIds: ['p1', 'p2'],
      allScopeIds: ['p1', 'p2', 'p3'],
      activityById: { p1: 10, p2: 20, p3: 30 },
      activeId: 'p2',
      overId: 'p1',
    });
    expect(pinnedMutation?.order).toEqual(['p2', 'p1', 'p3']);
    expect(pinnedMutation?.activity).toEqual({});

    const projectMutation = buildSessionReorderMutation({
      snapshot: {
        revision: 5,
        sessionOrderByScope: { '/repo': ['a', 'b', 'c', 'd', 'e'] },
        sessionOrderActivityByScope: { '/repo': { a: 5, b: 4, c: 3, d: 2, e: 1 } },
      },
      scopeKey: '/repo',
      visibleIds: ['a', 'b', 'e'],
      allScopeIds: ['a', 'b', 'c', 'd', 'e'],
      activityById: { a: 5, b: 4, c: 3, d: 2, e: 1 },
      activeId: 'a',
      overId: 'e',
    });
    expect(projectMutation?.order).toEqual(['b', 'e', 'c', 'd', 'a']);
    expect(projectMutation?.activity).toEqual({ a: 5, b: 4, c: 3, d: 2, e: 1 });
    expect(projectMutation?.optimistic.sessionOrderByScope['/repo']).toEqual(projectMutation?.order);
  });

  it('preserves local slots and baselines when only remote tasks are loaded during a move', () => {
    const scopeKey = TASK_SESSION_ORDER_SCOPE;
    const saved = ['local-a', 'remote-a', 'local-b', 'remote-b', 'local-c'];
    const activity = Object.fromEntries(saved.map((id, index) => [id, 100 - index]));
    const mutation = buildSessionReorderMutation({
      snapshot: { revision: 3, sessionOrderByScope: { [scopeKey]: saved }, sessionOrderActivityByScope: { [scopeKey]: activity } },
      scopeKey, visibleIds: ['remote-a', 'remote-b'], allScopeIds: ['remote-a', 'remote-b'],
      activityById: { 'remote-a': 99, 'remote-b': 97 }, activeId: 'remote-b', overId: 'remote-a',
    })!;
    expect(mutation.order).toEqual(['local-a', 'remote-b', 'local-b', 'remote-a', 'local-c']);
    expect(mutation.activity).toEqual(activity);
  });

  it('never pops stale lower-ranked loaded sessions into the visible project slice on reorder', () => {
    const scopeKey = '/repo';
    // Reproduces a real stale session-order.json where older unloaded rows and an older loaded row
    // (`stale-loaded`) sit ahead of newer visible rows (`c`, `d`, `e`), while `a` is unseen and `b` was bumped.
    const previousSnapshot = {
      revision: 12,
      sessionOrderByScope: {
        [scopeKey]: ['old-unloaded-0', 'b', 'old-unloaded-1', 'c', 'stale-loaded', 'd', 'old-unloaded-2', 'e', 'f'],
      },
      sessionOrderActivityByScope: {
        [scopeKey]: {
          'old-unloaded-0': 100,
          b: 200,
          'old-unloaded-1': 90,
          c: 500,
          'stale-loaded': 300,
          d: 450,
          'old-unloaded-2': 80,
          e: 400,
          f: 350,
        },
      },
    };
    const loadedSessions = [
      { id: 'a', updated: 600 },
      { id: 'b', updated: 550 },
      { id: 'c', updated: 500 },
      { id: 'd', updated: 450 },
      { id: 'e', updated: 400 },
      { id: 'f', updated: 350 },
      { id: 'stale-loaded', updated: 300 },
    ];
    // Effective order before drag has `a` and `b` promoted ahead of `c, stale-loaded, d, e, f`.
    const effectiveBefore = orderScopedSessions(loadedSessions, scopeKey, previousSnapshot);
    expect(effectiveBefore.map(s => s.id)).toEqual(['a', 'b', 'c', 'stale-loaded', 'd', 'e', 'f']);

    // Suppose `a, b, c, d, e` were all newer/visible (with `c, d, e` bumped past baseline too, and `stale-loaded` unbumped).
    const activeLoaded = [
      { id: 'a', updated: 600 },
      { id: 'b', updated: 550 },
      { id: 'c', updated: 520 },
      { id: 'd', updated: 510 },
      { id: 'e', updated: 505 },
      { id: 'f', updated: 350 },
      { id: 'stale-loaded', updated: 300 },
    ];
    const effectiveActive = orderScopedSessions(activeLoaded, scopeKey, previousSnapshot);
    expect(effectiveActive.map(s => s.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'stale-loaded', 'f']);

    // Drag `a` below `b` within the top-5 visible slice.
    const mutation = buildSessionReorderMutation({
      snapshot: previousSnapshot,
      scopeKey,
      visibleIds: ['a', 'b', 'c', 'd', 'e'],
      allScopeIds: effectiveActive.map(s => s.id),
      activityById: Object.fromEntries(activeLoaded.map(s => [s.id, s.updated])),
      activeId: 'a',
      overId: 'b',
    })!;

    // Re-running orderScopedSessions with the committed snapshot must show exact `[b, a, c, d, e]` at top —
    // `stale-loaded` must stay at index 5, never jumping between `c` and `d`!
    const effectiveAfter = orderScopedSessions(activeLoaded, scopeKey, mutation.optimistic);
    expect(effectiveAfter.map(s => s.id)).toEqual(['b', 'a', 'c', 'd', 'e', 'stale-loaded', 'f']);

    // Even if `old-unloaded-0` is later loaded via Show More, `[b, a, c, d, e]` stay ahead of it.
    const afterLoadMore = orderScopedSessions(
      [...activeLoaded, { id: 'old-unloaded-0', updated: 100 }],
      scopeKey,
      mutation.optimistic,
    );
    expect(afterLoadMore.slice(0, 5).map(s => s.id)).toEqual(['b', 'a', 'c', 'd', 'e']);
  });

  it('persists __tasks__ order while preserving attention-first natural fallback and bumping newer activity', () => {
    // Natural task order places an older attention-pending task ahead of a newer idle task.
    const rankedNatural = [
      { id: 'pending-old', updated: 50 },
      { id: 't1', updated: 300 },
      { id: 't2', updated: 200 },
    ];
    expect(orderTaskSessions(rankedNatural, null).map(s => s.id)).toEqual(['pending-old', 't1', 't2']);

    const mutation = buildSessionReorderMutation({
      snapshot: null,
      scopeKey: TASK_SESSION_ORDER_SCOPE,
      visibleIds: ['pending-old', 't1', 't2'],
      allScopeIds: ['pending-old', 't1', 't2'],
      activityById: { 'pending-old': 50, t1: 300, t2: 200 },
      activeId: 't2',
      overId: 'pending-old',
    });
    expect(mutation?.order).toEqual(['t2', 'pending-old', 't1']);
    expect(mutation?.activity).toEqual({ 'pending-old': 50, t1: 300, t2: 200 });

    // Immediate refresh returns the exact dragged order.
    expect(orderTaskSessions(rankedNatural, mutation!.optimistic).map(s => s.id)).toEqual([
      't2',
      'pending-old',
      't1',
    ]);

    // Later activity on t1 promotes t1 above unchanged dragged rows.
    const withNewActivity = [
      { id: 'pending-old', updated: 50 },
      { id: 't1', updated: 450 },
      { id: 't2', updated: 200 },
    ];
    expect(orderTaskSessions(withNewActivity, mutation!.optimistic).map(s => s.id)).toEqual([
      't1',
      't2',
      'pending-old',
    ]);
  });

  it('resolves adjacent session reorder steps and stops cleanly at boundaries', () => {
    expect(resolveAdjacentSessionReorder(['s1', 's2', 's3'], 's2', -1)).toEqual({
      activeId: 's2',
      overId: 's1',
      visibleIds: ['s1', 's2', 's3'],
    });
    expect(resolveAdjacentSessionReorder(['s1', 's2', 's3'], 's2', 1)).toEqual({
      activeId: 's2',
      overId: 's3',
      visibleIds: ['s1', 's2', 's3'],
    });
    expect(resolveAdjacentSessionReorder(['s1', 's2', 's3'], 's1', -1)).toBeNull();
    expect(resolveAdjacentSessionReorder(['s1', 's2', 's3'], 's3', 1)).toBeNull();
    expect(resolveAdjacentSessionReorder(['s1'], 's1', 1)).toBeNull();
    expect(resolveAdjacentSessionReorder(['s1', 's2'], 'missing', -1)).toBeNull();

    const step = resolveAdjacentSessionReorder(['s1', 's2', 's3'], 's3', -1)!;
    const mutation = buildSessionReorderMutation({
      snapshot: null,
      scopeKey: '/repo',
      visibleIds: step.visibleIds,
      allScopeIds: ['s1', 's2', 's3', 's4'],
      activityById: { s1: 300, s2: 200, s3: 100, s4: 50 },
      activeId: step.activeId,
      overId: step.overId,
    });
    expect(mutation?.order).toEqual(['s1', 's3', 's2', 's4']);
  });

  it('orders large already-sorted and unsorted scopes accurately via O(N) map reconstruction and handles duplicate IDs', () => {
    const sessions = Array.from({ length: 120 }, (_, i) => ({
      id: `s${i + 1}`,
      updated: 10000 - i * 10,
    }));
    const savedOrder = ['s50', 's1', 's99', 's50']; // duplicate in savedOrder should be ignored
    const snapshot = {
      revision: 3,
      sessionOrderByScope: { '/big': savedOrder },
      sessionOrderActivityByScope: {
        '/big': Object.fromEntries(sessions.map(s => [s.id, s.updated])),
      },
    };
    const ordered = orderScopedSessions(sessions, '/big', snapshot);
    expect(ordered.slice(0, 5).map(s => s.id)).toEqual(['s50', 's1', 's99', 's2', 's3']);
    expect(ordered).toHaveLength(120);

    // Unsorted input still orders remaining items by descending activity
    const reversed = [...sessions].reverse();
    const orderedFromUnsorted = orderScopedSessions(reversed, '/big', snapshot);
    expect(orderedFromUnsorted.map(s => s.id)).toEqual(ordered.map(s => s.id));

    // Duplicate session IDs fall back cleanly to rank sort without dropping entries
    const withDupes = [
      { id: 'a', updated: 10 },
      { id: 'b', updated: 20 },
      { id: 'a', updated: 5 },
    ];
    const dupeSnap = {
      revision: 1,
      sessionOrderByScope: { '/dup': ['a', 'b'] },
      sessionOrderActivityByScope: { '/dup': { a: 10, b: 20 } },
    };
    expect(orderScopedSessions(withDupes, '/dup', dupeSnap).map(s => s.id)).toEqual(['a', 'a', 'b']);

    // When savedActivity for a scope is absent, a newly active old session (e.g. opened from search
    // and sent a new message) still rises to the top instead of getting pinned behind saved rows.
    const noActivitySnap = {
      revision: 1,
      sessionOrderByScope: { '/repo': ['s3', 's1'] },
      sessionOrderActivityByScope: {},
    };
    const withBumpedOld = [
      { id: 's1', updated: 300 },
      { id: 's3', updated: 100 },
      { id: 'ancient-replied', updated: 999 },
    ];
    expect(orderScopedSessions(withBumpedOld, '/repo', noActivitySnap).map(s => s.id)).toEqual([
      'ancient-replied',
      's3',
      's1',
    ]);
  });
});

describe('createDesktopSidebarDrag', () => {
  function setupDrag(zoom = 1) {
    let gen = 1;
    let open = true;
    const commits: Array<{ scope: string; active: string; over: string; visible: readonly string[] }> = [];
    const beforeCommit = vi.fn();
    let scopes: Record<string, { ids: string[]; computeShifts?: boolean }> = {
      __pinned__: { ids: ['pin:p1', 'pin:p2'] },
      'project:proj1': { ids: ['ses:a', 'ses:b', 'ses:c'] },
      __projects__: { ids: ['proj:1', 'proj:2', 'proj:3'], computeShifts: false },
    };

    const drag = createDesktopSidebarDrag({
      zoom: () => zoom,
      current: () => open,
      generation: () => gen,
      onBeforeCommit: beforeCommit,
      resolveScope(scopeKey) {
        const entry = scopes[scopeKey];
        if (!entry || entry.ids.length < 2) return null;
        return {
          ids: () => entry.ids,
          computeShifts: entry.computeShifts,
          onCommit(active, over, visible) {
            commits.push({ scope: scopeKey, active, over, visible });
          },
        };
      },
    });

    const listRef = {
      measure: vi.fn(async () => ({ pagePosition: { x: 0, y: 0 }, bounds: { size: { width: 260, height: 600 } } })),
      scrollTo: vi.fn(),
    } as unknown as ListRef;
    drag.listRef(listRef);

    const bindFrame = (key: string, y: number, height = 34) => {
      const node = {
        measure: vi.fn(async () => ({ pagePosition: { x: 10, y }, bounds: { size: { width: 240, height } } })),
      } as unknown as ViewRef;
      drag.bindRowNode(key, node);
      return node;
    };

    return {
      drag,
      commits,
      beforeCommit,
      scopes,
      bindFrame,
      retire: () => { gen++; },
      close: () => { open = false; },
    };
  }

  it('reorders sessions within their owning scope, publishes shifts/overlay, and suppresses only the drag click', async () => {
    const f = setupDrag();
    f.bindFrame('ses:a', 100, 32);
    f.bindFrame('ses:b', 135, 32);
    f.bindFrame('ses:c', 170, 32);

    const h = f.drag.rowHandlers(() => 'project:proj1', () => 'ses:a');
    h.onTouchStartCapture(makeMouseEvent(116));
    h.onTouchMoveCapture(makeMouseEvent(126)); // 10pt >= 8pt activates
    expect(h.onMoveShouldSetResponderCapture()).toBe(true);
    expect(h.onResponderGrant()).toBe(true);
    expect(f.drag.dragging()).toBe(true);
    await settle();

    h.onResponderMove(makeMouseEvent(186)); // move over ses:c
    expect(f.drag.draggedKey()).toBe('ses:a');
    expect(f.drag.overKey()).toBe('ses:c');
    expect(f.drag.shifts().get('ses:b')).toBeLessThan(0);
    expect(f.drag.shifts().get('ses:c')).toBeLessThan(0);
    expect(f.drag.overlay()).toMatchObject({ id: 'ses:a', over: 'ses:c', x: 10, width: 240, height: 32 });

    h.onResponderRelease(makeMouseEvent(186, 24, 0));
    expect(f.drag.dragging()).toBe(false);
    expect(f.drag.overlay()).toBeNull();
    expect(f.beforeCommit).toHaveBeenCalledOnce();
    expect(f.commits).toEqual([
      { scope: 'project:proj1', active: 'ses:a', over: 'ses:c', visible: ['ses:a', 'ses:b', 'ses:c'] },
    ]);
    expect(f.drag.consumeClick('ses:a')).toBe(true);
    expect(f.drag.consumeClick('ses:a')).toBe(false);
    f.drag.dispose();
  });

  it('matches zoomed page positions to local row sizes and scroll offsets', async () => {
    const f = setupDrag(0.8);
    f.bindFrame('ses:a', 100, 35);
    f.bindFrame('ses:b', 128, 35);
    f.bindFrame('ses:c', 156, 35);
    const h = f.drag.rowHandlers(() => 'project:proj1', () => 'ses:a');
    h.onTouchStartCapture(makeMouseEvent(114));
    h.onTouchMoveCapture(makeMouseEvent(142));
    await settle();
    expect(f.drag.overlay()).toMatchObject({ y: 128, width: 192, height: 28, over: 'ses:b' });
    expect(f.drag.shifts().get('ses:b')).toBe(-35);
    f.drag.onScroll({ offset: { x: 0, y: 15 }, contentSize: { width: 260, height: 950 }, size: { width: 260, height: 600 }, zoomScale: 1 });
    h.onResponderRelease(makeMouseEvent(142, 24, 0));
    expect(f.commits[0]?.over).toBe('ses:b');
    f.drag.dispose();
  });

  it('keeps a quick mouse drop when the release arrives before row measurement', async () => {
    const f = setupDrag();
    f.bindFrame('ses:a', 100, 32);
    f.bindFrame('ses:b', 135, 32);
    const h = f.drag.rowHandlers(() => 'project:proj1', () => 'ses:a');
    h.onTouchStartCapture(makeMouseEvent(116));
    h.onTouchMoveCapture(makeMouseEvent(126));
    h.onTouchEndCapture(makeMouseEvent(151, 24, 0));
    h.onResponderRelease(makeMouseEvent(151, 24, 0));
    await settle();
    expect(f.commits).toHaveLength(1);
    expect(f.commits[0]).toMatchObject({ active: 'ses:a', over: 'ses:b' });
    expect(f.drag.dragging()).toBe(false);
    f.drag.dispose();
  });

  it.each(['cancel', 'retire', 'replace', 'reorder'] as const)('discards a pending mouse drop on %s', async reason => {
    const f = setupDrag();
    f.bindFrame('ses:a', 100, 32);
    f.bindFrame('ses:b', 135, 32);
    const h = f.drag.rowHandlers(() => 'project:proj1', () => 'ses:a');
    h.onTouchStartCapture(makeMouseEvent(116));
    h.onTouchMoveCapture(makeMouseEvent(150));
    h.onResponderRelease(makeMouseEvent(151, 24, 0));
    if (reason === 'cancel') f.drag.cancel();
    if (reason === 'retire') f.retire();
    if (reason === 'replace') h.onTouchStartCapture(makeMouseEvent(116));
    if (reason === 'reorder') f.scopes['project:proj1']!.ids.reverse();
    await settle();
    expect(f.commits).toHaveLength(0);
    expect(f.drag.dragging()).toBe(false);
    f.drag.dispose();
  });

  it('exposes dropEdgeFor without sibling shifts for project header dragging', async () => {
    const f = setupDrag();
    f.bindFrame('proj:1', 40, 30);
    f.bindFrame('proj:2', 180, 30);
    f.bindFrame('proj:3', 260, 30);

    const h = f.drag.rowHandlers(() => '__projects__', () => 'proj:1');
    h.onTouchStartCapture(makeMouseEvent(55));
    h.onTouchMoveCapture(makeMouseEvent(65));
    await settle();

    h.onResponderMove(makeMouseEvent(195));
    expect(f.drag.overKey()).toBe('proj:2');
    expect(f.drag.shifts().size).toBe(0);
    expect(f.drag.dropEdgeFor('proj:2')).toBe('after');
    expect(f.drag.dropEdgeFor('proj:1')).toBeNull();

    h.onResponderRelease(makeMouseEvent(195, 24, 0));
    expect(f.commits).toEqual([
      { scope: '__projects__', active: 'proj:1', over: 'proj:2', visible: ['proj:1', 'proj:2', 'proj:3'] },
    ]);
    f.drag.dispose();
  });

  it('keeps geometry recycle-safe when a newer List cell binds before an older cell unbinds', async () => {
    const f = setupDrag();
    const oldNode = f.bindFrame('ses:a', 100, 32);
    f.bindFrame('ses:b', 135, 32);
    f.bindFrame('ses:c', 170, 32);

    const newNode = f.bindFrame('ses:a', 100, 32);
    // Late unbind of the recycled older node must NOT erase newNode's geometry entry.
    f.drag.unbindRowNode('ses:a', oldNode);

    const h = f.drag.rowHandlers(() => 'project:proj1', () => 'ses:a');
    h.onTouchStartCapture(makeMouseEvent(116));
    h.onTouchMoveCapture(makeMouseEvent(126));
    await settle();
    expect(f.drag.overlay()?.id).toBe('ses:a');
    expect(newNode.measure).toHaveBeenCalledOnce();
    f.drag.dispose();
  });

  it('cancels cleanly on reconcile membership change or Escape cancel without committing', async () => {
    const f = setupDrag();
    f.bindFrame('ses:a', 100, 32);
    f.bindFrame('ses:b', 135, 32);
    f.bindFrame('ses:c', 170, 32);

    const h = f.drag.rowHandlers(() => 'project:proj1', () => 'ses:a');
    h.onTouchStartCapture(makeMouseEvent(116));
    h.onTouchMoveCapture(makeMouseEvent(126));
    await settle();
    h.onResponderMove(makeMouseEvent(150));
    expect(f.drag.dragging()).toBe(true);

    // Membership changes mid-drag -> reconcile cancels cleanly.
    f.scopes['project:proj1']!.ids = ['ses:a', 'ses:b'];
    f.drag.reconcile();
    expect(f.drag.dragging()).toBe(false);
    expect(f.drag.overlay()).toBeNull();
    h.onResponderRelease(makeMouseEvent(150, 24, 0));
    expect(f.commits).toHaveLength(0);
    f.drag.dispose();
  });

  it('clears drag shifts and commits the reordered list inside one atomic batch to prevent 1-frame drop flashes', async () => {
    const f = setupDrag();
    f.bindFrame('ses:a', 100, 32);
    f.bindFrame('ses:b', 135, 32);
    f.bindFrame('ses:c', 170, 32);

    const observations: Array<{ dragging: boolean; draggedKey: string | null; commits: number }> = [];
    signalRuntime.current!.effect(() => {
      observations.push({
        dragging: f.drag.dragging(),
        draggedKey: f.drag.draggedKey(),
        commits: f.commits.length,
      });
    });

    const h = f.drag.rowHandlers(() => 'project:proj1', () => 'ses:a');
    h.onTouchStartCapture(makeMouseEvent(116));
    h.onTouchMoveCapture(makeMouseEvent(126));
    await settle();
    h.onResponderMove(makeMouseEvent(186));
    observations.length = 0;

    h.onResponderRelease(makeMouseEvent(186, 24, 0));
    expect(f.commits).toHaveLength(1);
    // Observers must never see dragging=false / draggedKey=null before commit has executed.
    expect(observations).toEqual([{ dragging: false, draggedKey: null, commits: 1 }]);
    f.drag.dispose();
  });
});
