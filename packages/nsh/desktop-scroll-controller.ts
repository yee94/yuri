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

/** Re-engage bottom-following once the user scrolls within 48px of the bottom. */
export const BOTTOM_ENGAGE_THRESHOLD = 48;

/** Show the floating jump-to-bottom button only when detached AND >140px from bottom. */
export const JUMP_BUTTON_THRESHOLD = 140;

/** Upward delta required to detach on macOS mouse wheel / keyboard (no drag events). */
export const WHEEL_UP_DETACH_DELTA = 18;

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
}>;
export type DesktopScrollControllerDeps = Readonly<{
  listRef: () => DesktopScrollListRef | null | undefined;
  keys?: () => readonly string[];
  indexOf?: (key: string) => number | undefined;
  now?: () => number;
  programmaticGuardMs?: number;
  readingHoldFrame?: () => Promise<void>;
  readingHoldSettle?: () => Promise<void>;
  canLoadOlderHistory?: () => boolean;
  isLoadingOlderHistory?: () => boolean;
  onNeedOlderHistory?: () => void;
  autoLoadCooldownMs?: number;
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
  resumeFollowing: (options?: { animated?: boolean }) => void;
  pinImmediately: () => void;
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
  const guardMs = deps.programmaticGuardMs ?? DEFAULT_PROGRAMMATIC_GUARD_MS;
  const autoLoadCooldownMs = deps.autoLoadCooldownMs ?? HISTORY_AUTO_LOAD_COOLDOWN_MS;
  const following = signal(true);
  const distanceFromBottom = signal(0);
  const viewportMetrics = signal<TranscriptViewport | null>(null);

  const s = {
    dragging: false,
    momentum: false,
    interaction: 0,
    prevY: null as number | null,
    prevContentHeight: null as number | null,
    prevViewportHeight: null as number | null,
    programmaticTarget: null as 'end' | null,
    programmaticUntilMs: 0,
    lastAutoLoadAt: -Infinity,
    lastViewport: null as TranscriptViewport | null,
  };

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

  function pinToEnd(animated: boolean) {
    s.programmaticTarget = 'end';
    s.programmaticUntilMs = now() + (animated ? guardMs : Math.min(guardMs, 200));
    deps.listRef()?.scrollToEnd({ animated });
  }

  function remember(y: number, contentHeight: number, viewportHeight: number) {
    s.prevY = y;
    s.prevContentHeight = contentHeight;
    s.prevViewportHeight = viewportHeight;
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

    if (isProgrammaticActive()) {
      if (dist <= BOTTOM_ENGAGE_THRESHOLD) s.programmaticTarget = null;
      remember(y, contentHeight, viewportHeight);
      return;
    }

    const currentlyFollowing = untracked(following);
    // 1. Detect upward user scroll:
    //    a) Trackpad gesture or scrollbar thumb drag
    //    b) macOS notched mouse wheel / keyboard PageUp/ArrowUp (never emits onScrollDragStart)
    const dragUp =
      (s.dragging || s.momentum) &&
      s.prevY !== null &&
      y < s.prevY - DRAG_UP_DETACH_DELTA &&
      dist > BOTTOM_ENGAGE_THRESHOLD;
    const wheelOrKeyUp =
      !s.dragging &&
      !s.momentum &&
      s.prevY !== null &&
      s.prevContentHeight !== null &&
      s.prevViewportHeight !== null &&
      y < s.prevY - WHEEL_UP_DETACH_DELTA &&
      Math.abs(contentHeight - s.prevContentHeight) < 2 &&
      Math.abs(viewportHeight - s.prevViewportHeight) < 2 &&
      dist > BOTTOM_ENGAGE_THRESHOLD;

    const scrolledUp =
      dragUp ||
      wheelOrKeyUp ||
      (s.prevY !== null && y < s.prevY - DRAG_UP_DETACH_DELTA);

    if (dragUp || wheelOrKeyUp) {
      if (wheelOrKeyUp) s.interaction++;
      if (currentlyFollowing) following.set(false);
    } else if (!currentlyFollowing && dist <= BOTTOM_ENGAGE_THRESHOLD) {
      // 2. Re-engage following once user scrolls back within 48px of bottom.
      following.set(true);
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
  }

  function onScrollEnd(raw?: DesktopScrollEndInput) {
    s.dragging = false;
    s.momentum = false;
    s.programmaticTarget = null;

    let dist = untracked(distanceFromBottom);
    const y = raw && 'offset' in raw && raw.offset ? raw.offset.y : raw?.y;
    const contentHeight = raw?.contentHeight ?? s.prevContentHeight;
    const viewportHeight = raw?.viewportHeight ?? s.prevViewportHeight;
    if (typeof y === 'number' && Number.isFinite(y) && contentHeight !== null && viewportHeight !== null) {
      dist = calcDist(contentHeight, viewportHeight, y);
      distanceFromBottom.set(dist);
      s.prevY = y;
    }

    if (untracked(following) && dist > PIN_DRIFT_TOLERANCE) pinToEnd(false);
  }

  function resetForNewSession() {
    readingHold.cancel();
    s.dragging = false;
    s.momentum = false;
    s.interaction = 0;
    s.prevY = s.prevContentHeight = s.prevViewportHeight = null;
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
      s.dragging = true;
      s.interaction++;
      // User took direct control via trackpad gesture or scrollbar thumb.
      s.programmaticTarget = null;
    },
    onScrollDragEnd() {
      s.dragging = false;
    },
    onMomentumStart() {
      s.momentum = true;
      s.interaction++;
    },
    onMomentumEnd() {
      s.momentum = false;
    },
    onScroll,
    onScrollEnd,
    resumeFollowing(options?: { animated?: boolean }) {
      following.set(true);
      pinToEnd(options?.animated ?? true);
    },
    pinImmediately() {
      following.set(true);
      distanceFromBottom.set(0);
      pinToEnd(false);
    },
    holdReadingPosition: () => readingHold.prepare(),
    resetForNewSession,
    dispose: () => readingHold.cancel(),
  });
}
