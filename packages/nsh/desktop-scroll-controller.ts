import { computed, signal, untracked, type Accessor, type ScrollEvent, type Signal } from 'nsh';
import { createNativeReadingHold } from './history-reading-hold';
import type { TranscriptViewport } from './send-flight-plan';

/**
 * Stable native `maintainVisibleContentPosition` configs.
 *
 * CRITICAL (NSH `nsh-core/src/core/list.rs`):
 * Never toggle `maintainVisibleContentPosition` on `isStreaming()`. Doing so resets
 * `self.anchored_end = f32::NAN`, causing the commit that appends the first streamed
 * chunk (> threshold) to skip auto-scroll and permanently break bottom-following for
 * the rest of the reply, and flipping back on settle drops settled footers below the
 * viewport. Only toggle based on `following()`.
 */
export const DESKTOP_FOLLOW_BOTTOM = Object.freeze({ autoscrollToBottomThreshold: 120, animated: false });
export const DESKTOP_DETACHED_ANCHOR = Object.freeze({});

/** Re-engage bottom-following once the user scrolls back within 8px of the bottom (matches mobile NSH). */
export const BOTTOM_ENGAGE_THRESHOLD = 8;

/** Show the floating jump-to-bottom button only when detached AND >140px from bottom. */
export const JUMP_BUTTON_THRESHOLD = 140;

/** Cumulative upward delta required to detach on macOS mouse wheel / keyboard (no drag events). */
export const WHEEL_UP_DETACH_DELTA = 8;

/**
 * Proactive lead distance from the top at which desktop automatically starts
 * loading older history (aligned with WebView `useChatTimelineController`).
 */
export const HISTORY_LOAD_LEAD_MIN_PX = 900;
export const HISTORY_LOAD_VIEWPORT_FACTOR = 1.25;
export const HISTORY_AUTO_LOAD_COOLDOWN_MS = 400;

export function resolveDesktopHistoryLoadThreshold(viewportHeight: number): number {
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  return Math.max(HISTORY_LOAD_LEAD_MIN_PX, height * HISTORY_LOAD_VIEWPORT_FACTOR);
}

const DRAG_UP_DETACH_DELTA = 4;
const PIN_DRIFT_TOLERANCE = 4;
const DEFAULT_PROGRAMMATIC_GUARD_MS = 650;
const DEFAULT_ANCHOR_DEBOUNCE_MS = 120;
const ANCHOR_Y_DRIFT_TOLERANCE = 4;

/** Maximum number of per-session scroll snapshots retained in memory (LRU). */
export const DESKTOP_SCROLL_SNAPSHOT_MAX_ENTRIES = 64;

export type DesktopSessionScrollSnapshot = Readonly<{
  following: boolean;
  scrollY: number;
  distanceFromBottom: number;
  anchorKey?: string;
  anchorOffset?: number;
  visibleTailCount?: number;
}>;

export type DesktopScrollSnapshotStore = Readonly<{
  get: (key: string) => DesktopSessionScrollSnapshot | undefined;
  set: (key: string, snapshot: DesktopSessionScrollSnapshot) => void;
  delete: (key: string) => void;
  clear: () => void;
  size: () => number;
}>;

/** Bounded in-memory LRU cache preserving per-session transcript reading positions across switches. */
export function createDesktopScrollSnapshotStore(
  maxEntries = DESKTOP_SCROLL_SNAPSHOT_MAX_ENTRIES,
): DesktopScrollSnapshotStore {
  const limit = Math.max(1, Math.floor(maxEntries));
  const entries = new Map<string, DesktopSessionScrollSnapshot>();
  return Object.freeze({
    get(key: string) {
      const found = entries.get(key);
      if (!found) return undefined;
      entries.delete(key);
      entries.set(key, found);
      return found;
    },
    set(key: string, snapshot: DesktopSessionScrollSnapshot) {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, snapshot);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    delete(key: string) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    size: () => entries.size,
  });
}

export const desktopScrollSnapshots = createDesktopScrollSnapshotStore();

export type DesktopScrollMetrics = Readonly<{
  x: number;
  y: number;
  contentWidth: number;
  contentHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}>;
export type DesktopScrollInput = ScrollEvent | DesktopScrollMetrics;
export type DesktopScrollEndInput =
  | { offset?: { x?: number; y: number }; y?: number; contentHeight?: number; viewportHeight?: number }
  | undefined;
export type DesktopScrollListRef = Readonly<{
  scrollToEnd: (options?: { animated?: boolean }) => void;
  measureScrollPosition: () => Promise<{ index: number; offset: number } | null>;
  scrollToIndex: (options: { index: number; viewOffset: number; animated: boolean }) => void;
  scrollToOffset?: (options: { offset: number; animated?: boolean }) => void;
}>;
export type DesktopScrollControllerDeps = Readonly<{
  listRef: () => DesktopScrollListRef | null | undefined;
  keys?: () => readonly string[];
  indexOf?: (key: string) => number | undefined;
  now?: () => number;
  programmaticGuardMs?: number;
  anchorDebounceMs?: number;
  initialSnapshot?: DesktopSessionScrollSnapshot | null;
  readingHoldFrame?: () => Promise<void>;
  readingHoldSettle?: () => Promise<void>;
  canLoadOlderHistory?: () => boolean;
  isLoadingOlderHistory?: () => boolean;
  onNeedOlderHistory?: () => void;
  autoLoadCooldownMs?: number;
  canAutoPin?: () => boolean;
  scheduleFrame?: (callback: () => void) => () => void;
}>;
export type DesktopScrollController = Readonly<{
  following: Signal<boolean>;
  distanceFromBottom: Signal<number>;
  viewportMetrics: Signal<TranscriptViewport | null>;
  maintainVisibleContentPosition: Accessor<typeof DESKTOP_FOLLOW_BOTTOM | typeof DESKTOP_DETACHED_ANCHOR>;
  showJumpToBottom: Accessor<boolean>;
  viewport: () => TranscriptViewport | null;
  onScrollDragStart: () => void;
  onScrollDragEnd: () => void;
  onMomentumStart: () => void;
  onMomentumEnd: () => void;
  onScroll: (event: DesktopScrollInput) => void;
  onScrollEnd: (event?: DesktopScrollEndInput) => void;
  onViewportLayout: (viewportHeight: number) => void;
  onContentSizeChange: (contentHeight: number) => void;
  reconcileBottom: () => void;
  resumeFollowing: (options?: { animated?: boolean }) => void;
  pinImmediately: () => void;
  restoreSnapshot: (snapshot: DesktopSessionScrollSnapshot) => boolean;
  captureSnapshot: (extra?: { visibleTailCount?: number }) => DesktopSessionScrollSnapshot | null;
  hasUserInteracted: () => boolean;
  holdReadingPosition: () => Promise<() => void>;
  resetForNewSession: () => void;
  dispose: () => void;
}>;

const normalizeScrollInput = (event: DesktopScrollInput): DesktopScrollMetrics =>
  'offset' in event
    ? {
        x: event.offset.x,
        y: event.offset.y,
        contentWidth: event.contentSize.width,
        contentHeight: event.contentSize.height,
        viewportWidth: event.size.width,
        viewportHeight: event.size.height,
      }
    : event;

const calcDist = (contentHeight: number, viewportHeight: number, y: number) =>
  Math.max(0, Math.max(0, contentHeight - viewportHeight) - y);

/**
 * Single-writer desktop transcript scroll controller.
 *
 * Owns bottom-following (`吸底`), macOS mouse-wheel/keyboard upward-scroll detachment,
 * programmatic scroll-to-end guarding (no jump-button flicker), viewport-shrink
 * re-pinning (composer growth), and prepend reading-position hold.
 */
export function createDesktopScrollController(deps: DesktopScrollControllerDeps): DesktopScrollController {
  const now = deps.now ?? (() => Date.now());
  const scheduleFrame =
    deps.scheduleFrame ??
    ((callback: () => void) => {
      if (typeof requestAnimationFrame === 'function') {
        const id = requestAnimationFrame(callback);
        return () => cancelAnimationFrame(id);
      }
      const id = setTimeout(callback, 0);
      return () => clearTimeout(id);
    });
  const guardMs = deps.programmaticGuardMs ?? DEFAULT_PROGRAMMATIC_GUARD_MS;
  const anchorDebounceMs = deps.anchorDebounceMs ?? DEFAULT_ANCHOR_DEBOUNCE_MS;
  const autoLoadCooldownMs = deps.autoLoadCooldownMs ?? HISTORY_AUTO_LOAD_COOLDOWN_MS;
  const seededDetached = deps.initialSnapshot && !deps.initialSnapshot.following ? deps.initialSnapshot : null;
  const following = signal(!seededDetached);
  const distanceFromBottom = signal(seededDetached ? Math.max(0, seededDetached.distanceFromBottom) : 0);
  const viewportMetrics = signal<TranscriptViewport | null>(null);

  const s = {
    dragging: false,
    momentum: false,
    dragActiveSession: false,
    interaction: 0,
    hasObservedScroll: Boolean(seededDetached),
    prevY: seededDetached ? Math.max(0, seededDetached.scrollY) : (null as number | null),
    prevContentHeight: null as number | null,
    prevViewportHeight: null as number | null,
    latestContentHeight: null as number | null,
    latestViewportHeight: null as number | null,
    cancelBottomCheck: null as (() => void) | null,
    wheelUpAccum: 0,
    upwardFrames: 0,
    sawUpwardSinceRest: false,
    programmaticTarget: null as 'end' | 'restore' | null,
    programmaticUntilMs: 0,
    lastAutoLoadAt: -Infinity,
    lastViewport: null as TranscriptViewport | null,
    anchorKey: seededDetached?.anchorKey as string | undefined,
    anchorOffset: seededDetached?.anchorOffset as number | undefined,
    anchorCapturedAtY: seededDetached ? Math.max(0, seededDetached.scrollY) : (null as number | null),
    anchorEpoch: 0,
    anchorTimer: null as ReturnType<typeof setTimeout> | null,
    lastDetachedScrollAt: 0,
  };

  function clearBottomCheck() {
    if (s.cancelBottomCheck !== null) {
      s.cancelBottomCheck();
      s.cancelBottomCheck = null;
    }
  }

  function clearAnchorTimer() {
    if (s.anchorTimer !== null) {
      clearTimeout(s.anchorTimer);
      s.anchorTimer = null;
    }
  }

  function clearAnchor() {
    clearAnchorTimer();
    s.anchorEpoch += 1;
    s.anchorKey = undefined;
    s.anchorOffset = undefined;
    s.anchorCapturedAtY = null;
  }

  function sampleAnchor() {
    clearAnchorTimer();
    if (untracked(following)) return;
    const list = deps.listRef();
    const readKeys = deps.keys;
    if (!list || !readKeys) return;
    const epoch = ++s.anchorEpoch;
    const capturedAtY = s.prevY;
    void list
      .measureScrollPosition()
      .then(pos => {
        if (epoch !== s.anchorEpoch || untracked(following) || !pos) return;
        const key = readKeys()[pos.index];
        if (key === undefined || !Number.isFinite(pos.offset)) return;
        s.anchorKey = key;
        s.anchorOffset = pos.offset;
        s.anchorCapturedAtY = s.prevY ?? capturedAtY;
      })
      .catch(() => {});
  }

  function scheduleAnchorSample() {
    if (untracked(following) || !deps.keys) return;
    // Trackpad drag / momentum settles via onScrollEnd, which samples once immediately
    // — avoid allocating per-frame timers during 120Hz gesture scrolling.
    if (s.dragging || s.momentum) return;
    s.lastDetachedScrollAt = now();
    if (s.anchorTimer !== null) return;
    const tick = () => {
      const remaining = anchorDebounceMs - (now() - s.lastDetachedScrollAt);
      if (remaining > 0) {
        s.anchorTimer = setTimeout(tick, Math.max(16, remaining));
        return;
      }
      s.anchorTimer = null;
      sampleAnchor();
    };
    s.anchorTimer = setTimeout(tick, anchorDebounceMs);
  }

  const maintainVisibleContentPosition = computed(() =>
    following() ? DESKTOP_FOLLOW_BOTTOM : DESKTOP_DETACHED_ANCHOR,
  );
  const showJumpToBottom = computed(() => !following() && distanceFromBottom() > JUMP_BUTTON_THRESHOLD);

  const readingHold = createNativeReadingHold({
    list: () => deps.listRef() ?? null,
    keys: () => deps.keys?.() ?? [],
    indexOf: key => deps.indexOf?.(key),
    atLatest: () => untracked(following),
    pinEdge: () => false,
    interaction: () => s.interaction,
    idle: () => !s.dragging && !s.momentum,
    ...(deps.readingHoldFrame ? { frame: deps.readingHoldFrame } : {}),
    ...(deps.readingHoldSettle ? { settle: deps.readingHoldSettle } : {}),
  });

  function isProgrammaticActive(): boolean {
    if (s.programmaticTarget === null) return false;
    if (now() > s.programmaticUntilMs) {
      s.programmaticTarget = null;
      return false;
    }
    return true;
  }

  function resetUpwardTrackers() {
    s.wheelUpAccum = 0;
    s.upwardFrames = 0;
    s.sawUpwardSinceRest = false;
  }

  function pinToEnd(animated: boolean) {
    clearBottomCheck();
    clearAnchor();
    resetUpwardTrackers();
    s.dragActiveSession = false;
    s.programmaticTarget = 'end';
    s.programmaticUntilMs = now() + (animated ? guardMs : Math.min(guardMs, 200));
    deps.listRef()?.scrollToEnd({ animated });
  }

  function reconcileBottom() {
    clearBottomCheck();
    if (!untracked(following) || s.dragging || s.momentum || s.sawUpwardSinceRest) return;
    if (deps.canAutoPin?.() === false) return;
    const ch = s.latestContentHeight ?? s.prevContentHeight;
    const vh = s.latestViewportHeight ?? s.prevViewportHeight;
    if (ch === null || vh === null || !(vh > 0) || ch <= vh + PIN_DRIFT_TOLERANCE) return;
    const dist = calcDist(ch, vh, s.prevY ?? 0);
    if (dist !== untracked(distanceFromBottom)) distanceFromBottom.set(dist);
    if (dist > PIN_DRIFT_TOLERANCE) pinToEnd(false);
  }

  function scheduleBottomCheck() {
    if (s.cancelBottomCheck !== null) return;
    if (!untracked(following) || s.dragging || s.momentum || s.sawUpwardSinceRest) return;
    if (deps.canAutoPin?.() === false) return;
    s.cancelBottomCheck = scheduleFrame(() => {
      s.cancelBottomCheck = null;
      reconcileBottom();
    });
  }

  function onViewportLayout(viewportHeight: number) {
    if (!Number.isFinite(viewportHeight) || !(viewportHeight > 0)) return;
    const prevVh = s.latestViewportHeight ?? s.prevViewportHeight;
    s.latestViewportHeight = viewportHeight;
    const ch = s.latestContentHeight ?? s.prevContentHeight;
    if (ch !== null && ch > viewportHeight + PIN_DRIFT_TOLERANCE) {
      const dist = calcDist(ch, viewportHeight, s.prevY ?? 0);
      if (s.prevY !== null || dist > PIN_DRIFT_TOLERANCE) {
        distanceFromBottom.set(dist);
      }
      if (prevVh !== null && viewportHeight < prevVh - 1 && dist > PIN_DRIFT_TOLERANCE) {
        scheduleBottomCheck();
      }
    }
  }

  function onContentSizeChange(contentHeight: number) {
    if (!Number.isFinite(contentHeight) || contentHeight < 0) return;
    const prevKnown = s.latestContentHeight ?? s.prevContentHeight;
    s.latestContentHeight = contentHeight;
    const vh = s.latestViewportHeight ?? s.prevViewportHeight;
    if (vh !== null && vh > 0) {
      if (s.prevY !== null) {
        distanceFromBottom.set(calcDist(contentHeight, vh, s.prevY));
      } else if (contentHeight > vh + PIN_DRIFT_TOLERANCE) {
        distanceFromBottom.set(calcDist(contentHeight, vh, 0));
      }
    }
    const grew = prevKnown === null || contentHeight > prevKnown + 0.5;
    if (grew && untracked(following) && !s.dragging && !s.momentum && !s.sawUpwardSinceRest) {
      scheduleBottomCheck();
    }
  }

  function restoreSnapshot(snapshot: DesktopSessionScrollSnapshot): boolean {
    if (snapshot.following) return false;
    const list = deps.listRef();
    if (!list) return false;
    clearBottomCheck();
    clearAnchorTimer();
    resetUpwardTrackers();
    s.dragActiveSession = false;
    const targetY = Number.isFinite(snapshot.scrollY) ? Math.max(0, snapshot.scrollY) : 0;
    const targetDist = Number.isFinite(snapshot.distanceFromBottom) ? Math.max(0, snapshot.distanceFromBottom) : 0;
    s.programmaticTarget = 'restore';
    s.programmaticUntilMs = now() + Math.min(guardMs, 260);
    s.hasObservedScroll = true;
    s.prevY = targetY;
    s.anchorKey = snapshot.anchorKey;
    s.anchorOffset = snapshot.anchorOffset;
    s.anchorCapturedAtY = targetY;
    following.set(false);
    distanceFromBottom.set(targetDist);

    const index = snapshot.anchorKey !== undefined ? deps.indexOf?.(snapshot.anchorKey) : undefined;
    if (
      index !== undefined &&
      index >= 0 &&
      typeof snapshot.anchorOffset === 'number' &&
      Number.isFinite(snapshot.anchorOffset)
    ) {
      list.scrollToIndex({ index, viewOffset: -snapshot.anchorOffset, animated: false });
      return true;
    }
    if (typeof list.scrollToOffset === 'function') {
      list.scrollToOffset({ offset: targetY, animated: false });
      return true;
    }
    return false;
  }

  function captureSnapshot(extra?: { visibleTailCount?: number }): DesktopSessionScrollSnapshot | null {
    if (!s.hasObservedScroll) return null;
    const tailCount =
      typeof extra?.visibleTailCount === 'number' && Number.isFinite(extra.visibleTailCount) && extra.visibleTailCount > 0
        ? Math.floor(extra.visibleTailCount)
        : undefined;
    const y = s.prevY !== null && Number.isFinite(s.prevY) ? Math.max(0, s.prevY) : 0;
    if (untracked(following)) {
      return {
        following: true,
        scrollY: y,
        distanceFromBottom: 0,
        ...(tailCount !== undefined ? { visibleTailCount: tailCount } : {}),
      };
    }
    const anchorFresh =
      s.anchorKey !== undefined &&
      typeof s.anchorOffset === 'number' &&
      Number.isFinite(s.anchorOffset) &&
      s.anchorCapturedAtY !== null &&
      Math.abs(y - s.anchorCapturedAtY) <= ANCHOR_Y_DRIFT_TOLERANCE;
    return {
      following: false,
      scrollY: y,
      distanceFromBottom: Math.max(0, untracked(distanceFromBottom)),
      ...(anchorFresh ? { anchorKey: s.anchorKey, anchorOffset: s.anchorOffset } : {}),
      ...(tailCount !== undefined ? { visibleTailCount: tailCount } : {}),
    };
  }

  function remember(y: number, contentHeight: number, viewportHeight: number) {
    s.hasObservedScroll = true;
    s.prevY = y;
    s.prevContentHeight = contentHeight;
    s.prevViewportHeight = viewportHeight;
    s.latestContentHeight = contentHeight;
    if (viewportHeight > 0) s.latestViewportHeight = viewportHeight;
  }

  function onScroll(raw: DesktopScrollInput) {
    const { y, contentHeight, viewportHeight } = normalizeScrollInput(raw);
    if (!Number.isFinite(y) || !Number.isFinite(contentHeight) || !Number.isFinite(viewportHeight)) return;
    if (viewportHeight > 0) {
      const prev = s.lastViewport;
      s.lastViewport = { contentHeight, viewportHeight };
      if (
        !prev ||
        Math.abs(prev.contentHeight - contentHeight) > 2 ||
        Math.abs(prev.viewportHeight - viewportHeight) > 2
      ) {
        viewportMetrics.set(s.lastViewport);
      }
    }

    const dist = calcDist(contentHeight, viewportHeight, y);
    distanceFromBottom.set(dist);
    if (dist <= PIN_DRIFT_TOLERANCE) clearBottomCheck();

    const prevMaxY =
      s.prevContentHeight !== null && s.prevViewportHeight !== null
        ? Math.max(0, s.prevContentHeight - s.prevViewportHeight)
        : null;
    const maxY = Math.max(0, contentHeight - viewportHeight);
    const sameContent = s.prevContentHeight !== null && Math.abs(contentHeight - s.prevContentHeight) < 2;
    const sameViewport = s.prevViewportHeight !== null && Math.abs(viewportHeight - s.prevViewportHeight) < 2;
    const dy = s.prevY !== null ? s.prevY - y : 0;
    const clampedByShrink = prevMaxY !== null && maxY < prevMaxY - 0.5 && dist <= BOTTOM_ENGAGE_THRESHOLD;

    if (isProgrammaticActive()) {
      // Allow a wheel/keyboard upward scroll to interrupt an in-flight programmatic scroll-to-end.
      const interruptedEndByWheelUp =
        s.programmaticTarget === 'end' &&
        sameContent &&
        sameViewport &&
        dy > DRAG_UP_DETACH_DELTA &&
        dist > BOTTOM_ENGAGE_THRESHOLD;
      if (interruptedEndByWheelUp) {
        s.programmaticTarget = null;
      } else {
        if (s.programmaticTarget === 'restore' && s.interaction === 0 && s.anchorKey !== undefined) {
          s.anchorCapturedAtY = y;
        }
        remember(y, contentHeight, viewportHeight);
        return;
      }
    }

    const currentlyFollowing = untracked(following);
    // Track cumulative upward travel across frames so smooth mouse-wheel / slow trackpad ticks
    // and upward wheel scrolling during streaming growth reliably detach from bottom-following.
    if (dy > 0.5 && !clampedByShrink) {
      clearBottomCheck();
      s.sawUpwardSinceRest = true;
      if (sameViewport && (sameContent || contentHeight >= (s.prevContentHeight ?? contentHeight) - 1)) {
        s.wheelUpAccum += dy;
        s.upwardFrames += 1;
      } else {
        s.wheelUpAccum = 0;
        s.upwardFrames = 0;
      }
    } else if (dy < -0.5) {
      resetUpwardTrackers();
    }

    // 1. Detect upward user scroll:
    //    a) Trackpad gesture or scrollbar thumb drag
    //    b) macOS mouse wheel (smooth or notched) / keyboard PageUp/ArrowUp (never emits onScrollDragStart)
    const dragUp =
      (s.dragging || s.momentum) &&
      s.prevY !== null &&
      dy > DRAG_UP_DETACH_DELTA &&
      dist > BOTTOM_ENGAGE_THRESHOLD;
    const wheelOrKeyUpSteady =
      !s.dragging &&
      !s.momentum &&
      sameContent &&
      sameViewport &&
      s.wheelUpAccum >= WHEEL_UP_DETACH_DELTA &&
      dist > BOTTOM_ENGAGE_THRESHOLD;
    const wheelOrKeyUpStreaming =
      !s.dragging &&
      !s.momentum &&
      sameViewport &&
      s.upwardFrames >= 2 &&
      s.wheelUpAccum >= WHEEL_UP_DETACH_DELTA &&
      dist > BOTTOM_ENGAGE_THRESHOLD;
    const wheelOrKeyUp = wheelOrKeyUpSteady || wheelOrKeyUpStreaming;

    const scrolledUp =
      dragUp ||
      wheelOrKeyUp ||
      (s.prevY !== null && dy > DRAG_UP_DETACH_DELTA && !clampedByShrink);
    const scrolledDown = s.prevY !== null && y > s.prevY + 0.5;

    if (dragUp || wheelOrKeyUp) {
      if (wheelOrKeyUp) s.interaction++;
      if (currentlyFollowing) following.set(false);
    } else if (!currentlyFollowing && !s.dragging && scrolledDown && dist <= BOTTOM_ENGAGE_THRESHOLD) {
      // 2. Re-engage following only when the user actually scrolls back down to the bottom
      //    (never passively when layout shrinkage brings dist inside the threshold, and never mid-drag).
      following.set(true);
      clearAnchor();
    } else if (
      currentlyFollowing &&
      !s.dragging &&
      !s.momentum &&
      s.prevViewportHeight !== null &&
      viewportHeight < s.prevViewportHeight - 1 &&
      dist > PIN_DRIFT_TOLERANCE
    ) {
      // 3. Viewport shrunk while idle & following (e.g. composer grew taller, queue/attachments appeared).
      pinToEnd(false);
    }

    // 4. Proactive desktop top-lead pagination (WebView-aligned):
    //    Trigger older-history loading once the reader scrolls within lead distance
    //    of the top while detached (never while pinned at the bottom of a tall list).
    if (
      deps.onNeedOlderHistory &&
      deps.canLoadOlderHistory?.() &&
      !deps.isLoadingOlderHistory?.()
    ) {
      const leadThreshold = resolveDesktopHistoryLoadThreshold(viewportHeight);
      const detachedNearTop = !untracked(following) && y <= leadThreshold && (scrolledUp || y <= 80);
      const shortContentUp = scrolledUp && contentHeight <= viewportHeight + 60 && y <= 80;
      if ((detachedNearTop || shortContentUp) && now() - s.lastAutoLoadAt >= autoLoadCooldownMs) {
        s.lastAutoLoadAt = now();
        deps.onNeedOlderHistory();
      }
    }

    remember(y, contentHeight, viewportHeight);
    if (!untracked(following)) scheduleAnchorSample();
  }

  function onScrollEnd(raw?: DesktopScrollEndInput) {
    const wasDraggingOrMomentum = s.dragActiveSession || s.dragging || s.momentum;
    const sawUpward = s.sawUpwardSinceRest;
    const prevYBeforeEnd = s.prevY;
    s.dragging = false;
    s.momentum = false;
    s.dragActiveSession = false;
    resetUpwardTrackers();
    s.programmaticTarget = null;

    let dist = untracked(distanceFromBottom);
    const y = raw && 'offset' in raw && raw.offset ? raw.offset.y : raw?.y;
    const contentHeight = raw?.contentHeight ?? s.latestContentHeight ?? s.prevContentHeight;
    const viewportHeight = raw?.viewportHeight ?? s.latestViewportHeight ?? s.prevViewportHeight;
    const finalMovedUp =
      typeof y === 'number' &&
      Number.isFinite(y) &&
      prevYBeforeEnd !== null &&
      y < prevYBeforeEnd - 0.5;
    if (typeof y === 'number' && Number.isFinite(y) && contentHeight !== null && viewportHeight !== null) {
      dist = calcDist(contentHeight, viewportHeight, y);
      distanceFromBottom.set(dist);
      s.hasObservedScroll = true;
      s.prevY = y;
    }

    if (untracked(following)) {
      if ((sawUpward || finalMovedUp) && dist > BOTTOM_ENGAGE_THRESHOLD) {
        clearBottomCheck();
        s.interaction++;
        following.set(false);
        sampleAnchor();
      } else if (dist > PIN_DRIFT_TOLERANCE) {
        pinToEnd(false);
      } else {
        clearBottomCheck();
      }
    } else if (wasDraggingOrMomentum && dist <= BOTTOM_ENGAGE_THRESHOLD) {
      following.set(true);
      clearAnchor();
    } else {
      sampleAnchor();
    }
  }

  function resetForNewSession() {
    clearBottomCheck();
    readingHold.cancel();
    clearAnchor();
    resetUpwardTrackers();
    s.dragging = false;
    s.momentum = false;
    s.dragActiveSession = false;
    s.interaction = 0;
    s.hasObservedScroll = false;
    s.prevY = s.prevContentHeight = s.prevViewportHeight = null;
    s.latestContentHeight = s.latestViewportHeight = null;
    s.programmaticTarget = null;
    s.programmaticUntilMs = 0;
    s.lastAutoLoadAt = -Infinity;
    s.lastViewport = null;
    viewportMetrics.set(null);
    following.set(true);
    distanceFromBottom.set(0);
  }

  return Object.freeze({
    following,
    distanceFromBottom,
    viewportMetrics,
    maintainVisibleContentPosition,
    showJumpToBottom,
    viewport: () => s.lastViewport,
    onScrollDragStart() {
      clearBottomCheck();
      s.dragging = true;
      s.dragActiveSession = true;
      s.interaction++;
      s.wheelUpAccum = 0;
      s.upwardFrames = 0;
      // User took direct control via trackpad gesture or scrollbar thumb.
      // Immediately release native follow_end (aligned with mobile chat-scroll-controller)
      // so streaming chunks arriving mid-drag cannot pull the reader back to the bottom.
      s.programmaticTarget = null;
      if (untracked(following)) following.set(false);
    },
    onScrollDragEnd() {
      s.dragging = false;
    },
    onMomentumStart() {
      s.momentum = true;
      s.dragActiveSession = true;
      s.interaction++;
    },
    onMomentumEnd() {
      s.momentum = false;
    },
    onScroll,
    onScrollEnd,
    onViewportLayout,
    onContentSizeChange,
    reconcileBottom,
    resumeFollowing(options?: { animated?: boolean }) {
      following.set(true);
      pinToEnd(options?.animated ?? true);
    },
    pinImmediately() {
      following.set(true);
      distanceFromBottom.set(0);
      pinToEnd(false);
    },
    restoreSnapshot,
    captureSnapshot,
    hasUserInteracted: () => s.interaction > 0,
    holdReadingPosition: () => readingHold.prepare(),
    resetForNewSession,
    dispose() {
      clearBottomCheck();
      clearAnchor();
      readingHold.cancel();
    },
  });
}
