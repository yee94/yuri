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
  DESKTOP_DETACHED_ANCHOR,
  DESKTOP_FOLLOW_BOTTOM,
  JUMP_BUTTON_THRESHOLD,
  WHEEL_UP_DETACH_DELTA,
} from './desktop-scroll-controller';

function makeListRef() {
  const scrollToEnd = vi.fn();
  const scrollToIndex = vi.fn();
  const measureScrollPosition = vi.fn<() => Promise<{ index: number; offset: number } | null>>(
    async () => ({ index: 2, offset: 36 }),
  );
  const ref: DesktopScrollListRef = {
    scrollToEnd,
    scrollToIndex,
    measureScrollPosition,
  };
  return { ref, scrollToEnd, scrollToIndex, measureScrollPosition };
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
});
