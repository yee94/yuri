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
export const DESKTOP_FOLLOW_BOTTOM = Object.freeze({
  autoscrollToBottomThreshold: 120,
  animated: false,
});
export const DESKTOP_DETACHED_ANCHOR = Object.freeze({});

/** Re-engage bottom-following once the user scrolls within 48px of the bottom. */
export const BOTTOM_ENGAGE_THRESHOLD = 48;

/** Show the floating jump-to-bottom button only when detached AND >140px from bottom. */
export const JUMP_BUTTON_THRESHOLD = 140;

/** Upward delta required to detach on macOS mouse wheel / keyboard (no drag events). */
export const WHEEL_UP_DETACH_DELTA = 18;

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
}>;

export type DesktopScrollController = Readonly<{
  following: Signal<boolean>;
  distanceFromBottom: Signal<number>;
  maintainVisibleContentPosition: Accessor<
    typeof DESKTOP_FOLLOW_BOTTOM | typeof DESKTOP_DETACHED_ANCHOR
  >;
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

function normalizeScrollInput(event: DesktopScrollInput): DesktopScrollMetrics {
  if ('offset' in event) {
    return {
      x: event.offset.x,
      y: event.offset.y,
      contentWidth: event.contentSize.width,
      contentHeight: event.contentSize.height,
      viewportWidth: event.size.width,
      viewportHeight: event.size.height,
    };
  }
  return event;
}

/**
 * Single-writer desktop transcript scroll controller.
 *
 * Owns bottom-following (`吸底`), macOS mouse-wheel/keyboard upward-scroll detachment,
 * programmatic scroll-to-end guarding (no jump-button flicker), viewport-shrink
 * re-pinning (composer growth), and prepend reading-position hold.
 */
export function createDesktopScrollController(
  deps: DesktopScrollControllerDeps,
): DesktopScrollController {
  const now = deps.now ?? (() => Date.now());
  const guardMs = deps.programmaticGuardMs ?? DEFAULT_PROGRAMMATIC_GUARD_MS;

  const following = signal(true);
  const distanceFromBottom = signal(0);

  let dragging = false;
  let momentum = false;
  let interaction = 0;
  let prevY: number | null = null;
  let prevContentHeight: number | null = null;
  let prevViewportHeight: number | null = null;
  let programmaticTarget: 'end' | null = null;
  let programmaticUntilMs = 0;
  let lastViewport: TranscriptViewport | null = null;

  const maintainVisibleContentPosition = computed(() =>
    following() ? DESKTOP_FOLLOW_BOTTOM : DESKTOP_DETACHED_ANCHOR,
  );

  const showJumpToBottom = computed(
    () => !following() && distanceFromBottom() > JUMP_BUTTON_THRESHOLD,
  );

  const readingHold = createNativeReadingHold({
    list: () => deps.listRef() ?? null,
    keys: () => deps.keys?.() ?? [],
    indexOf: key => deps.indexOf?.(key),
    atLatest: () => untracked(following),
    pinEdge: () => false,
    interaction: () => interaction,
    idle: () => !dragging && !momentum,
    ...(deps.readingHoldFrame ? { frame: deps.readingHoldFrame } : {}),
    ...(deps.readingHoldSettle ? { settle: deps.readingHoldSettle } : {}),
  });

  function isProgrammaticActive(): boolean {
    if (programmaticTarget === null) return false;
    if (now() > programmaticUntilMs) {
      programmaticTarget = null;
      return false;
    }
    return true;
  }

  function enterProgrammaticEnd(animated: boolean) {
    programmaticTarget = 'end';
    programmaticUntilMs = now() + (animated ? guardMs : Math.min(guardMs, 200));
  }

  function onScrollDragStart() {
    dragging = true;
    interaction++;
    // User took direct control via trackpad gesture or scrollbar thumb.
    programmaticTarget = null;
  }

  function onScrollDragEnd() {
    dragging = false;
  }

  function onMomentumStart() {
    momentum = true;
    interaction++;
  }

  function onMomentumEnd() {
    momentum = false;
  }

  function onScroll(raw: DesktopScrollInput) {
    const metrics = normalizeScrollInput(raw);
    const { y, contentHeight, viewportHeight } = metrics;
    if (
      !Number.isFinite(y) ||
      !Number.isFinite(contentHeight) ||
      !Number.isFinite(viewportHeight)
    ) {
      return;
    }

    if (viewportHeight > 0) {
      lastViewport = { contentHeight, viewportHeight };
    }

    const maxY = Math.max(0, contentHeight - viewportHeight);
    const dist = Math.max(0, maxY - y);
    distanceFromBottom.set(dist);

    const programmatic = isProgrammaticActive();
    if (programmatic) {
      if (dist <= BOTTOM_ENGAGE_THRESHOLD) {
        programmaticTarget = null;
      }
      prevY = y;
      prevContentHeight = contentHeight;
      prevViewportHeight = viewportHeight;
      return;
    }

    const currentlyFollowing = untracked(following);

    // 1. Detect upward user scroll:
    //    a) Trackpad gesture or scrollbar thumb drag
    //    b) macOS notched mouse wheel / keyboard PageUp/ArrowUp (never emits onScrollDragStart)
    const dragUp =
      (dragging || momentum) &&
      prevY !== null &&
      y < prevY - DRAG_UP_DETACH_DELTA &&
      dist > BOTTOM_ENGAGE_THRESHOLD;
    const wheelOrKeyUp =
      !dragging &&
      !momentum &&
      prevY !== null &&
      prevContentHeight !== null &&
      prevViewportHeight !== null &&
      y < prevY - WHEEL_UP_DETACH_DELTA &&
      Math.abs(contentHeight - prevContentHeight) < 2 &&
      Math.abs(viewportHeight - prevViewportHeight) < 2 &&
      dist > BOTTOM_ENGAGE_THRESHOLD;

    if (dragUp || wheelOrKeyUp) {
      if (wheelOrKeyUp) interaction++;
      if (currentlyFollowing) following.set(false);
    } else if (!currentlyFollowing && dist <= BOTTOM_ENGAGE_THRESHOLD) {
      // 2. Re-engage following once user scrolls back within 48px of bottom.
      following.set(true);
    } else if (
      currentlyFollowing &&
      !dragging &&
      !momentum &&
      prevViewportHeight !== null &&
      viewportHeight < prevViewportHeight - 1 &&
      dist > PIN_DRIFT_TOLERANCE
    ) {
      // 3. Viewport shrunk while idle & following (e.g. composer grew taller, queue/attachments appeared).
      enterProgrammaticEnd(false);
      deps.listRef()?.scrollToEnd({ animated: false });
    }

    prevY = y;
    prevContentHeight = contentHeight;
    prevViewportHeight = viewportHeight;
  }

  function onScrollEnd(raw?: DesktopScrollEndInput) {
    dragging = false;
    momentum = false;
    programmaticTarget = null;

    let dist = untracked(distanceFromBottom);
    const y = raw && 'offset' in raw && raw.offset ? raw.offset.y : raw?.y;
    const contentHeight = raw?.contentHeight ?? prevContentHeight;
    const viewportHeight = raw?.viewportHeight ?? prevViewportHeight;
    if (
      typeof y === 'number' &&
      Number.isFinite(y) &&
      contentHeight !== null &&
      viewportHeight !== null
    ) {
      const maxY = Math.max(0, contentHeight - viewportHeight);
      dist = Math.max(0, maxY - y);
      distanceFromBottom.set(dist);
      prevY = y;
    }

    if (untracked(following) && dist > PIN_DRIFT_TOLERANCE) {
      enterProgrammaticEnd(false);
      deps.listRef()?.scrollToEnd({ animated: false });
    }
  }

  function resumeFollowing(options?: { animated?: boolean }) {
    const animated = options?.animated ?? true;
    following.set(true);
    enterProgrammaticEnd(animated);
    deps.listRef()?.scrollToEnd({ animated });
  }

  function pinImmediately() {
    following.set(true);
    distanceFromBottom.set(0);
    enterProgrammaticEnd(false);
    deps.listRef()?.scrollToEnd({ animated: false });
  }

  function holdReadingPosition() {
    return readingHold.prepare();
  }

  function resetForNewSession() {
    readingHold.cancel();
    dragging = false;
    momentum = false;
    interaction = 0;
    prevY = null;
    prevContentHeight = null;
    prevViewportHeight = null;
    programmaticTarget = null;
    programmaticUntilMs = 0;
    lastViewport = null;
    following.set(true);
    distanceFromBottom.set(0);
  }

  function dispose() {
    readingHold.cancel();
  }

  return Object.freeze({
    following,
    distanceFromBottom,
    maintainVisibleContentPosition,
    showJumpToBottom,
    viewport: () => lastViewport,
    onScrollDragStart,
    onScrollDragEnd,
    onMomentumStart,
    onMomentumEnd,
    onScroll,
    onScrollEnd,
    resumeFollowing,
    pinImmediately,
    holdReadingPosition,
    resetForNewSession,
    dispose,
  });
}
