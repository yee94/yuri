import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopScrollListRef } from './desktop-scroll-controller';

const mockNsh = vi.hoisted(() => {
  type Reaction = { run: () => void; dependencies: Set<Set<Reaction>> };
  let tracking: Reaction | undefined;

  const untracked = <T>(work: () => T): T => {
    const before = tracking;
    tracking = undefined;
    try {
      return work();
    } finally {
      tracking = before;
    }
  };

  function signal<T>(initial: T) {
    let value = initial;
    const dependencies = new Set<Reaction>();
    const read = () => {
      if (tracking) {
        dependencies.add(tracking);
        tracking.dependencies.add(dependencies);
      }
      return value;
    };
    const set = (next: T) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const reaction of [...dependencies]) reaction.run();
    };
    return Object.assign(read, { set, update: (fn: (prev: T) => T) => set(fn(value)) });
  }

  function computed<T>(fn: () => T) {
    return () => fn();
  }

  return { signal, computed, untracked };
});

vi.mock('nsh', () => mockNsh);

import {
  BOTTOM_ENGAGE_THRESHOLD,
  createDesktopScrollController,
  createDesktopScrollSnapshotStore,
  DESKTOP_DETACHED_ANCHOR,
  DESKTOP_FOLLOW_BOTTOM,
  JUMP_BUTTON_THRESHOLD,
  WHEEL_UP_DETACH_DELTA,
} from './desktop-scroll-controller';

function makeListRef() {
  const scrollToEnd = vi.fn();
  const scrollToIndex = vi.fn();
  const scrollToOffset = vi.fn();
  const measureScrollPosition = vi.fn<() => Promise<{ index: number; offset: number } | null>>(
    async () => ({ index: 2, offset: 36 }),
  );
  const ref: DesktopScrollListRef = {
    scrollToEnd,
    scrollToIndex,
    scrollToOffset,
    measureScrollPosition,
  };
  return { ref, scrollToEnd, scrollToIndex, scrollToOffset, measureScrollPosition };
}

describe('createDesktopScrollController', () => {
  it('keeps maintainVisibleContentPosition fixed to DESKTOP_FOLLOW_BOTTOM across idle -> streaming -> settled', () => {
    const { ref } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    // Initial idle state
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);
    expect(ctrl.maintainVisibleContentPosition()).toEqual({
      autoscrollToBottomThreshold: 120,
      animated: false,
    });

    // Establish bottom baseline
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);

    // Streaming chunks arrive and grow contentHeight rapidly
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1740,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);

    // Rust auto-scroll catches up to new bottom, then streaming settles and adds footer/changes card
    ctrl.onScroll({
      x: 0,
      y: 1140,
      contentWidth: 800,
      contentHeight: 1740,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    ctrl.onScroll({
      x: 0,
      y: 1140,
      contentWidth: 800,
      contentHeight: 1810,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);
    expect(ctrl.showJumpToBottom()).toBe(false);
  });

  it('detaches on macOS mouse wheel / keyboard upward scroll without drag events and shows jump button past 140px', () => {
    const { ref } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    // Resting at bottom (maxY = 1000)
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.showJumpToBottom()).toBe(false);

    // Mouse wheel up by 60px (> WHEEL_UP_DETACH_DELTA=18 and dist=60 > BOTTOM_ENGAGE_THRESHOLD=48)
    ctrl.onScroll({
      x: 0,
      y: 1000 - Math.max(WHEEL_UP_DETACH_DELTA + 10, BOTTOM_ENGAGE_THRESHOLD + 12),
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
    // Still <= 140px from bottom -> button stays hidden
    expect(ctrl.showJumpToBottom()).toBe(false);

    // Continue wheeling up past 140px from bottom -> button appears
    ctrl.onScroll({
      x: 0,
      y: 1000 - (JUMP_BUTTON_THRESHOLD + 60),
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.showJumpToBottom()).toBe(true);
  });

  it('re-engages following and hides jump button when scrolling back within 48px of bottom', () => {
    const { ref } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    // Wheel up 300px
    ctrl.onScroll({
      x: 0,
      y: 700,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.showJumpToBottom()).toBe(true);

    // Scroll back down to 80px from bottom -> still detached, button hidden (<= 140)
    ctrl.onScroll({
      x: 0,
      y: 920,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.showJumpToBottom()).toBe(false);

    // Scroll within 48px of bottom -> re-engages following
    ctrl.onScroll({
      x: 0,
      y: 1000 - BOTTOM_ENGAGE_THRESHOLD,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);
    expect(ctrl.showJumpToBottom()).toBe(false);
  });

  it('does not flicker showJumpToBottom during animated resumeFollowing intermediate frames', () => {
    let clock = 1000;
    const { ref, scrollToEnd } = makeListRef();
    const ctrl = createDesktopScrollController({
      listRef: () => ref,
      now: () => clock,
    });

    // Detach far up (dist = 600)
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    ctrl.onScroll({
      x: 0,
      y: 400,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.showJumpToBottom()).toBe(true);

    // Click jump-to-bottom button
    ctrl.resumeFollowing({ animated: true });
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: true });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.showJumpToBottom()).toBe(false);

    // Intermediate animation frames still have dist > 140 (and even a jitter frame)
    clock += 16;
    ctrl.onScroll({
      x: 0,
      y: 520,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.showJumpToBottom()).toBe(false);

    clock += 16;
    ctrl.onScroll({
      x: 0,
      y: 780,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.showJumpToBottom()).toBe(false);

    // Reaches bottom
    clock += 16;
    ctrl.onScroll({
      x: 0,
      y: 990,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.showJumpToBottom()).toBe(false);
  });

  it('never falsely detaches following on streaming content growth (even with NSH ScrollEvent shape)', () => {
    const { ref } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    // Use native NSH ScrollEvent shape
    ctrl.onScroll({
      offset: { x: 0, y: 800 },
      contentSize: { width: 800, height: 1400 },
      size: { width: 800, height: 600 },
      zoomScale: 1,
    });

    // Streaming appends tall markdown/code block (+260px) before native auto-scroll catches up
    ctrl.onScroll({
      offset: { x: 0, y: 770 },
      contentSize: { width: 800, height: 1660 },
      size: { width: 800, height: 600 },
      zoomScale: 1,
    });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);
    expect(ctrl.showJumpToBottom()).toBe(false);
  });

  it('re-pins synchronously when viewport shrinks while idle and following (composer growth)', () => {
    const { ref, scrollToEnd } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    // At bottom: maxY = 1600 - 600 = 1000
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(scrollToEnd).not.toHaveBeenCalled();

    // Composer grows by 80px -> viewport shrinks 600 -> 520, maxY becomes 1080, dist becomes 80 > 4
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 520,
    });
    expect(ctrl.following()).toBe(true);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });

  it('re-pins in onScrollEnd if following is true and dist > 4', () => {
    const { ref, scrollToEnd } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    // Content grew while following, leaving dist = 60 when scroll ends
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1660,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    ctrl.onScrollEnd({ offset: { y: 1000 } });

    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });

  it('pinImmediately re-engages following even from a detached scrolled-up state (message submit)', () => {
    const { ref, scrollToEnd } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    // Scroll far up via trackpad drag
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    ctrl.onScrollDragStart();
    ctrl.onScroll({
      x: 0,
      y: 200,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    ctrl.onScrollDragEnd();
    expect(ctrl.following()).toBe(false);
    expect(ctrl.showJumpToBottom()).toBe(true);

    // User submits a new message -> pinImmediately()
    ctrl.pinImmediately();
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);
    expect(ctrl.showJumpToBottom()).toBe(false);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });

  it('holds reading position on older-history prepend when detached and resets cleanly for new sessions', async () => {
    const { ref, scrollToIndex, measureScrollPosition } = makeListRef();
    let keys = ['row-1', 'row-2', 'row-3'];
    const ctrl = createDesktopScrollController({
      listRef: () => ref,
      keys: () => keys,
      indexOf: key => {
        const idx = keys.indexOf(key);
        return idx >= 0 ? idx : undefined;
      },
      readingHoldFrame: async () => {},
      readingHoldSettle: async () => {},
    });

    // Detach upward first
    ctrl.onScroll({
      x: 0,
      y: 1000,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    ctrl.onScroll({
      x: 0,
      y: 500,
      contentWidth: 800,
      contentHeight: 1600,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(ctrl.following()).toBe(false);

    // Prepare before prepend: captured row-3 at index 2, offset 36
    measureScrollPosition.mockResolvedValueOnce({ index: 2, offset: 36 });
    const afterCommit = await ctrl.holdReadingPosition();

    // Older rows prepended -> row-3 moves to index 4, but native scroll drifted to index 2
    keys = ['older-1', 'older-2', 'row-1', 'row-2', 'row-3'];
    measureScrollPosition.mockResolvedValue({ index: 2, offset: 36 });
    afterCommit();

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(scrollToIndex).toHaveBeenCalledWith({ index: 4, viewOffset: -36, animated: false });

    // Reset for a newly selected session
    ctrl.resetForNewSession();
    expect(ctrl.following()).toBe(true);
    expect(ctrl.distanceFromBottom()).toBe(0);
    expect(ctrl.showJumpToBottom()).toBe(false);
    expect(ctrl.viewport()).toBeNull();
    expect(ctrl.viewportMetrics()).toBeNull();
  });

  it('proactively triggers older history when scrolling up into the top lead threshold while detached', () => {
    const { ref } = makeListRef();
    let clock = 1000;
    let canLoad = true;
    let loading = false;
    const onNeedOlderHistory = vi.fn();
    const ctrl = createDesktopScrollController({
      listRef: () => ref,
      now: () => clock,
      canLoadOlderHistory: () => canLoad,
      isLoadingOlderHistory: () => loading,
      onNeedOlderHistory,
    });

    // Establish bottom baseline on a tall transcript (contentHeight 4000, viewport 800 -> lead = 1000)
    ctrl.onScroll({
      x: 0,
      y: 3200,
      contentWidth: 800,
      contentHeight: 4000,
      viewportWidth: 800,
      viewportHeight: 800,
    });
    expect(onNeedOlderHistory).not.toHaveBeenCalled();

    // Scroll up, still well below the top lead threshold (y = 2000 > 1000)
    clock += 500;
    ctrl.onScroll({
      x: 0,
      y: 2000,
      contentWidth: 800,
      contentHeight: 4000,
      viewportWidth: 800,
      viewportHeight: 800,
    });
    expect(ctrl.following()).toBe(false);
    expect(onNeedOlderHistory).not.toHaveBeenCalled();

    // Cross into the lead threshold (y = 850 <= 1000) -> auto-loads older history proactively
    clock += 500;
    ctrl.onScroll({
      x: 0,
      y: 850,
      contentWidth: 800,
      contentHeight: 4000,
      viewportWidth: 800,
      viewportHeight: 800,
    });
    expect(onNeedOlderHistory).toHaveBeenCalledTimes(1);

    // Burst wheel tick within cooldown does not duplicate request
    clock += 50;
    ctrl.onScroll({
      x: 0,
      y: 780,
      contentWidth: 800,
      contentHeight: 4000,
      viewportWidth: 800,
      viewportHeight: 800,
    });
    expect(onNeedOlderHistory).toHaveBeenCalledTimes(1);

    // While loading, even after cooldown, does not fire again
    clock += 1000;
    loading = true;
    ctrl.onScroll({
      x: 0,
      y: 600,
      contentWidth: 800,
      contentHeight: 4000,
      viewportWidth: 800,
      viewportHeight: 800,
    });
    expect(onNeedOlderHistory).toHaveBeenCalledTimes(1);

    // Once finished and still scrolling up near top -> triggers next page
    loading = false;
    ctrl.onScroll({
      x: 0,
      y: 400,
      contentWidth: 800,
      contentHeight: 4000,
      viewportWidth: 800,
      viewportHeight: 800,
    });
    expect(onNeedOlderHistory).toHaveBeenCalledTimes(2);

    // Exhausted history never triggers again
    canLoad = false;
    clock += 1000;
    ctrl.onScroll({
      x: 0,
      y: 100,
      contentWidth: 800,
      contentHeight: 4000,
      viewportWidth: 800,
      viewportHeight: 800,
    });
    expect(onNeedOlderHistory).toHaveBeenCalledTimes(2);
  });

  it('never triggers older history while pinned at bottom of a tall transcript', () => {
    const { ref } = makeListRef();
    const onNeedOlderHistory = vi.fn();
    const ctrl = createDesktopScrollController({
      listRef: () => ref,
      canLoadOlderHistory: () => true,
      isLoadingOlderHistory: () => false,
      onNeedOlderHistory,
    });

    // Even when contentHeight is modest (1400, viewport 800, y = 600 <= lead 1000),
    // staying pinned at bottom (following === true) must not trigger older history on downward/steady frames.
    ctrl.onScroll({
      x: 0,
      y: 600,
      contentWidth: 800,
      contentHeight: 1400,
      viewportWidth: 800,
      viewportHeight: 800,
    });
    expect(ctrl.following()).toBe(true);
    expect(onNeedOlderHistory).not.toHaveBeenCalled();
    expect(ctrl.viewportMetrics()).toEqual({ contentHeight: 1400, viewportHeight: 800 });
  });

  it('captures row-anchored detached scroll snapshots and restores exact reading position across session switches', async () => {
    const keys = ['row-0', 'row-1', 'row-2', 'row-3'];
    const first = makeListRef();
    first.measureScrollPosition.mockResolvedValue({ index: 1, offset: 42 });
    const ctrlA = createDesktopScrollController({
      listRef: () => first.ref,
      keys: () => keys,
      indexOf: key => {
        const idx = keys.indexOf(key);
        return idx >= 0 ? idx : undefined;
      },
    });

    // Establish bottom baseline, then scroll upward to read older turns and settle.
    ctrlA.onScroll({ x: 0, y: 1200, contentWidth: 800, contentHeight: 1800, viewportWidth: 800, viewportHeight: 600 });
    ctrlA.onScroll({ x: 0, y: 420, contentWidth: 800, contentHeight: 1800, viewportWidth: 800, viewportHeight: 600 });
    ctrlA.onScrollEnd({ offset: { y: 420 } });
    await Promise.resolve();

    const snapshot = ctrlA.captureSnapshot({ visibleTailCount: 120 });
    expect(snapshot).toEqual({
      following: false,
      scrollY: 420,
      distanceFromBottom: 780,
      anchorKey: 'row-1',
      anchorOffset: 42,
      visibleTailCount: 120,
    });
    ctrlA.dispose();

    // Return to session: even if a newer row arrived at the end or earlier rows shifted index,
    // restoreSnapshot restores by anchorKey + viewOffset while keeping following=false.
    const nextKeys = ['older-0', ...keys, 'row-4'];
    const second = makeListRef();
    const onNeedOlderHistory = vi.fn();
    const ctrlB = createDesktopScrollController({
      listRef: () => second.ref,
      keys: () => nextKeys,
      indexOf: key => {
        const idx = nextKeys.indexOf(key);
        return idx >= 0 ? idx : undefined;
      },
      initialSnapshot: snapshot,
      canLoadOlderHistory: () => true,
      onNeedOlderHistory,
    });

    expect(ctrlB.following()).toBe(false);
    expect(ctrlB.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
    expect(ctrlB.showJumpToBottom()).toBe(true);

    expect(ctrlB.restoreSnapshot(snapshot!)).toBe(true);
    expect(second.scrollToIndex).toHaveBeenCalledWith({ index: 2, viewOffset: -42, animated: false });
    expect(second.scrollToOffset).not.toHaveBeenCalled();

    // Synthetic onScroll during restore guard does not re-engage following or trigger older-history fetch.
    ctrlB.onScroll({ x: 0, y: 430, contentWidth: 800, contentHeight: 1900, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrlB.following()).toBe(false);
    expect(onNeedOlderHistory).not.toHaveBeenCalled();

    // Leaving again without scrolling preserves the seeded anchor snapshot cleanly.
    const reCaptured = ctrlB.captureSnapshot({ visibleTailCount: 120 });
    expect(reCaptured?.anchorKey).toBe('row-1');
    expect(reCaptured?.anchorOffset).toBe(42);
    ctrlB.dispose();
  });

  it('falls back to scrollToOffset when anchor is stale after rapid scroll or missing from rows', async () => {
    const keys = ['row-0', 'row-1', 'row-2'];
    const first = makeListRef();
    first.measureScrollPosition.mockResolvedValue({ index: 2, offset: 18 });
    const ctrl = createDesktopScrollController({
      listRef: () => first.ref,
      keys: () => keys,
      indexOf: key => {
        const idx = keys.indexOf(key);
        return idx >= 0 ? idx : undefined;
      },
    });

    ctrl.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrl.onScroll({ x: 0, y: 600, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrl.onScrollEnd({ offset: { y: 600 } });
    await Promise.resolve();

    // User immediately scrolls far higher and switches session before the next anchor sample lands.
    ctrl.onScroll({ x: 0, y: 95, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    const snapshot = ctrl.captureSnapshot();
    expect(snapshot).toEqual({
      following: false,
      scrollY: 95,
      distanceFromBottom: 905,
    });
    ctrl.dispose();

    const second = makeListRef();
    const restored = createDesktopScrollController({
      listRef: () => second.ref,
      keys: () => keys,
      indexOf: () => undefined,
      initialSnapshot: snapshot,
    });
    expect(restored.restoreSnapshot(snapshot!)).toBe(true);
    expect(second.scrollToIndex).not.toHaveBeenCalled();
    expect(second.scrollToOffset).toHaveBeenCalledWith({ offset: 95, animated: false });
    restored.dispose();
  });

  it('retains snapshots in LRU order up to the configured cap', () => {
    const store = createDesktopScrollSnapshotStore(2);
    const snapA = { following: false, scrollY: 100, distanceFromBottom: 400 };
    const snapB = { following: false, scrollY: 200, distanceFromBottom: 300 };
    const snapC = { following: true, scrollY: 500, distanceFromBottom: 0 };

    store.set('a', snapA);
    store.set('b', snapB);
    // Touch 'a' so 'b' becomes least-recently used.
    expect(store.get('a')).toBe(snapA);
    store.set('c', snapC);

    expect(store.size()).toBe(2);
    expect(store.get('b')).toBeUndefined();
    expect(store.get('a')).toBe(snapA);
    expect(store.get('c')).toBe(snapC);
  });

  it('detaches immediately on trackpad/scrollbar drag and stays detached when released slightly above bottom (within native 120px threshold)', () => {
    const { ref, scrollToEnd } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    // Resting at bottom (maxY = 1000)
    ctrl.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);

    // User starts trackpad/scrollbar drag: must immediately disable native follow_end
    // so mid-drag streaming updates cannot fight the gesture or pull back to bottom.
    ctrl.onScrollDragStart();
    expect(ctrl.following()).toBe(false);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);

    // Scroll slightly above bottom by 24px (inside old 48px threshold and native 120px threshold)
    ctrl.onScroll({ x: 0, y: 976, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrl.onScrollDragEnd();
    ctrl.onScrollEnd({ offset: { y: 976 } });

    expect(ctrl.following()).toBe(false);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
    expect(scrollToEnd).not.toHaveBeenCalled();

    // New streaming content arrives while scrolled slightly up: must stay detached and never auto-scroll
    ctrl.onScroll({ x: 0, y: 976, contentWidth: 800, contentHeight: 1760, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
    expect(scrollToEnd).not.toHaveBeenCalled();

    // Dragging back down to bottom re-engages following only on rest at bottom
    ctrl.onScrollDragStart();
    ctrl.onScroll({ x: 0, y: 1160, contentWidth: 800, contentHeight: 1760, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrl.following()).toBe(false); // still dragging
    ctrl.onScrollDragEnd();
    ctrl.onScrollEnd({ offset: { y: 1160 } });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);
  });

  it('detaches on slow/smooth mouse-wheel upward scroll across multiple small-delta frames (no drag events)', () => {
    const { ref, scrollToEnd } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    ctrl.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });

    // Smooth mouse wheel emits 5px steps per frame (each smaller than single-frame threshold)
    for (const y of [995, 990, 985, 980, 975, 970]) {
      ctrl.onScroll({ x: 0, y, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    }
    expect(ctrl.following()).toBe(false);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);

    // Wheel glide comes to rest 30px above bottom: must NOT snap back to bottom
    ctrl.onScrollEnd({ offset: { y: 970 } });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  it('detaches when user wheels upward during active streaming content growth (multi-frame and single-notch rest)', () => {
    // Case 1: consecutive wheel-up frames while contentHeight grows every frame
    const a = makeListRef();
    const ctrlA = createDesktopScrollController({ listRef: () => a.ref });
    ctrlA.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrlA.onScroll({ x: 0, y: 988, contentWidth: 800, contentHeight: 1624, viewportWidth: 800, viewportHeight: 600 });
    ctrlA.onScroll({ x: 0, y: 976, contentWidth: 800, contentHeight: 1648, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrlA.following()).toBe(false);
    expect(ctrlA.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
    ctrlA.onScrollEnd({ offset: { y: 976 } });
    expect(a.scrollToEnd).not.toHaveBeenCalled();

    // Case 2: single notched wheel-up step colliding with a streaming growth frame, followed by onScrollEnd
    const b = makeListRef();
    const ctrlB = createDesktopScrollController({ listRef: () => b.ref });
    ctrlB.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrlB.onScroll({ x: 0, y: 970, contentWidth: 800, contentHeight: 1624, viewportWidth: 800, viewportHeight: 600 });
    ctrlB.onScrollEnd({ offset: { y: 970 } });
    expect(ctrlB.following()).toBe(false);
    expect(ctrlB.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
    expect(b.scrollToEnd).not.toHaveBeenCalled();

    // Case 3: small steady wheel-up tick (4px) followed immediately by a streaming growth frame with another 5px up
    const c = makeListRef();
    const ctrlC = createDesktopScrollController({ listRef: () => c.ref });
    ctrlC.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrlC.onScroll({ x: 0, y: 996, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrlC.onScroll({ x: 0, y: 991, contentWidth: 800, contentHeight: 1620, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrlC.following()).toBe(false);
    expect(ctrlC.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
  });

  it('never passively re-engages following when layout shrinkage brings dist inside threshold without user downward scroll', () => {
    const { ref } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref });

    ctrl.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrl.onScroll({ x: 0, y: 920, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrl.following()).toBe(false);

    // Collapsing a reasoning block or footer shrinks contentHeight so dist becomes 4px (<= threshold),
    // while scrollY did NOT move downward -> must remain detached.
    ctrl.onScroll({ x: 0, y: 920, contentWidth: 800, contentHeight: 1524, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);
  });

  it('interrupts animated resumeFollowing when the user wheels upward mid-flight and restores following on bottom-rest tap', () => {
    let clock = 1000;
    const { ref } = makeListRef();
    const ctrl = createDesktopScrollController({ listRef: () => ref, now: () => clock });

    ctrl.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrl.onScroll({ x: 0, y: 400, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrl.following()).toBe(false);

    ctrl.resumeFollowing({ animated: true });
    clock += 16;
    ctrl.onScroll({ x: 0, y: 600, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrl.following()).toBe(true);

    // User wheels upward during the animated scroll -> immediately cancels programmatic guard and detaches
    clock += 16;
    ctrl.onScroll({ x: 0, y: 560, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    expect(ctrl.following()).toBe(false);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_DETACHED_ANCHOR);

    // Restoring at bottom after a trackpad touch that stayed at bottom
    ctrl.pinImmediately();
    clock += 300;
    ctrl.onScroll({ x: 0, y: 1000, contentWidth: 800, contentHeight: 1600, viewportWidth: 800, viewportHeight: 600 });
    ctrl.onScrollDragStart();
    expect(ctrl.following()).toBe(false);
    ctrl.onScrollDragEnd();
    ctrl.onScrollEnd({ offset: { y: 1000 } });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.maintainVisibleContentPosition()).toBe(DESKTOP_FOLLOW_BOTTOM);
  });

  it('avoids per-frame anchor timer churn during 120Hz drag/momentum gestures and coalesces wheel bursts', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1000;
      const keys = ['row-0', 'row-1', 'row-2', 'row-3'];
      const { ref, measureScrollPosition } = makeListRef();
      measureScrollPosition.mockResolvedValue({ index: 1, offset: 24 });

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const ctrl = createDesktopScrollController({
        listRef: () => ref,
        keys: () => keys,
        indexOf: key => {
          const idx = keys.indexOf(key);
          return idx >= 0 ? idx : undefined;
        },
        now: () => clock,
        anchorDebounceMs: 120,
      });

      // Establish bottom baseline
      ctrl.onScroll({ x: 0, y: 2000, contentWidth: 800, contentHeight: 2600, viewportWidth: 800, viewportHeight: 600 });
      setTimeoutSpy.mockClear();

      // 120 frames of trackpad drag + momentum: zero anchor timers allocated and zero mid-gesture native queries.
      ctrl.onScrollDragStart();
      for (let i = 1; i <= 60; i += 1) {
        clock += 8;
        ctrl.onScroll({ x: 0, y: 2000 - i * 10, contentWidth: 800, contentHeight: 2600, viewportWidth: 800, viewportHeight: 600 });
      }
      ctrl.onScrollDragEnd();
      ctrl.onMomentumStart();
      for (let i = 61; i <= 120; i += 1) {
        clock += 8;
        ctrl.onScroll({ x: 0, y: 2000 - i * 10, contentWidth: 800, contentHeight: 2600, viewportWidth: 800, viewportHeight: 600 });
      }
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(measureScrollPosition).not.toHaveBeenCalled();

      // Gesture settles -> exactly 1 native anchor sample.
      ctrl.onMomentumEnd();
      ctrl.onScrollEnd({ offset: { y: 800 } });
      await Promise.resolve();
      expect(measureScrollPosition).toHaveBeenCalledTimes(1);

      // Mouse-wheel burst (40 frames over 320ms without drag flags): coalesces into minimal trailing ticks, not 40 timers.
      setTimeoutSpy.mockClear();
      measureScrollPosition.mockClear();
      for (let i = 1; i <= 40; i += 1) {
        clock += 8;
        ctrl.onScroll({ x: 0, y: 800 - i * 5, contentWidth: 800, contentHeight: 2600, viewportWidth: 800, viewportHeight: 600 });
      }
      expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(1);
      expect(measureScrollPosition).not.toHaveBeenCalled();

      clock += 140;
      vi.advanceTimersByTime(140);
      await Promise.resolve();
      expect(measureScrollPosition).toHaveBeenCalledTimes(1);
      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-pins on the next frame when content grows while following and native follow_end stalls (e.g. +132px reply behind composer)', () => {
    const queued: Array<() => void> = [];
    const scheduleFrame = (cb: () => void) => {
      queued.push(cb);
      return () => {
        const idx = queued.indexOf(cb);
        if (idx >= 0) queued.splice(idx, 1);
      };
    };
    const { ref, scrollToEnd } = makeListRef();
    const ctrl = createDesktopScrollController({
      listRef: () => ref,
      scheduleFrame,
    });

    // Resting at bottom of 1280x673 viewport after user message lands (y=248, ch=921, vh=673)
    ctrl.onViewportLayout(673);
    ctrl.onScroll({ x: 0, y: 248, contentWidth: 1018, contentHeight: 921, viewportWidth: 1018, viewportHeight: 673 });
    expect(ctrl.following()).toBe(true);
    expect(ctrl.distanceFromBottom()).toBe(0);

    // Assistant reply ("CHAT_OK" + header + footer + gap = +132px) grows List content,
    // while native follow_end fails to scroll (no catch-up onScroll before next frame).
    ctrl.onContentSizeChange(1053);
    expect(ctrl.distanceFromBottom()).toBe(132);
    expect(ctrl.showJumpToBottom()).toBe(false);
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(queued).toHaveLength(1);

    // Next frame detects drift > 4 while following & idle and re-pins to bottom.
    queued.shift()!();
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
    expect(ctrl.following()).toBe(true);

    // When native follow_end DOES catch up before the frame fires, no extra scrollToEnd is issued.
    scrollToEnd.mockClear();
    ctrl.onScroll({ x: 0, y: 380, contentWidth: 1018, contentHeight: 1053, viewportWidth: 1018, viewportHeight: 673 });
    ctrl.onContentSizeChange(1153);
    expect(queued).toHaveLength(1);
    ctrl.onScroll({ x: 0, y: 480, contentWidth: 1018, contentHeight: 1153, viewportWidth: 1018, viewportHeight: 673 });
    expect(queued).toHaveLength(0);
    expect(scrollToEnd).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('re-pins when a short transcript crosses viewport height without prior onScroll, and never pulls a detached or gesturing user', () => {
    const queued: Array<() => void> = [];
    const scheduleFrame = (cb: () => void) => {
      queued.push(cb);
      return () => {
        const idx = queued.indexOf(cb);
        if (idx >= 0) queued.splice(idx, 1);
      };
    };
    let autoPinAllowed = true;
    const { ref, scrollToEnd } = makeListRef();
    const ctrl = createDesktopScrollController({
      listRef: () => ref,
      canAutoPin: () => autoPinAllowed,
      scheduleFrame,
    });

    // 1. Short transcript (500 <= 673) stays un-scrolled; crossing 673 -> 805 re-pins if native missed it.
    ctrl.onViewportLayout(673);
    ctrl.onContentSizeChange(500);
    if (queued.length) queued.shift()!();
    expect(scrollToEnd).not.toHaveBeenCalled();

    ctrl.onContentSizeChange(805);
    expect(queued).toHaveLength(1);
    queued.shift()!();
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });

    // 2. Hidden / background warm-pooled view (canAutoPin = false) does not schedule auto-pin.
    scrollToEnd.mockClear();
    ctrl.onScroll({ x: 0, y: 132, contentWidth: 1018, contentHeight: 805, viewportWidth: 1018, viewportHeight: 673 });
    autoPinAllowed = false;
    ctrl.onContentSizeChange(960);
    expect(queued).toHaveLength(0);
    expect(scrollToEnd).not.toHaveBeenCalled();
    autoPinAllowed = true;

    // 3. User starts dragging before frame fires -> pending auto-pin is cancelled and never snaps back.
    ctrl.onContentSizeChange(1040);
    expect(queued).toHaveLength(1);
    ctrl.onScrollDragStart();
    expect(queued).toHaveLength(0);
    expect(ctrl.following()).toBe(false);
    ctrl.onScroll({ x: 0, y: 100, contentWidth: 1018, contentHeight: 1040, viewportWidth: 1018, viewportHeight: 673 });
    ctrl.onScrollDragEnd();
    ctrl.onScrollEnd({ offset: { y: 100 } });
    expect(ctrl.following()).toBe(false);

    // 4. Detached user receiving more content updates distanceFromBottom accurately but NEVER auto-scrolls.
    ctrl.onContentSizeChange(1200);
    expect(queued).toHaveLength(0);
    expect(ctrl.distanceFromBottom()).toBe(1200 - 673 - 100);
    expect(ctrl.showJumpToBottom()).toBe(true);
    expect(scrollToEnd).not.toHaveBeenCalled();

    // 5. reconcileBottom() is a no-op when detached, and re-pins when following with residual drift (e.g. post send-flight).
    ctrl.reconcileBottom();
    expect(scrollToEnd).not.toHaveBeenCalled();
    ctrl.following.set(true);
    ctrl.reconcileBottom();
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
    ctrl.dispose();
  });

  it('keeps desktop native nsh-core list.rs follow_end patches and desktop-chat scroll wiring in sync', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const stageSource = readFileSync(path.join(dir, 'desktop/window-appearance/stage.mjs'), 'utf8');
    expect(stageSource).toContain("edit('nsh-core/src/core/list.rs'");
    expect(stageSource).toContain('let enabling = self.follow_end.is_none() && threshold.is_some();');
    expect(stageSource).toContain('if !self.anchored_end.is_nan() && self.last_row_being_measured() {');
    expect(stageSource).toContain('if !opening && delta <= 0.0 {');

    const chatSource = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');
    expect(chatSource).toContain('scroll.onContentSizeChange(height)');
    expect(chatSource).toContain('scroll.onViewportLayout(e.bounds.size.height)');
    expect(chatSource).toContain('scroll.reconcileBottom()');
    expect(chatSource).toContain('const wasAtBottom = wasFollowing && untracked(scroll.distanceFromBottom) <= 4;');
  });
});
