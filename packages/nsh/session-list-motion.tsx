import {
  batch,
  cleanup,
  createAnimatedValue,
  effect,
  reduceMotion,
  signal,
  untracked,
  View,
  type Accessor,
  type AnimatedValue,
  type JSX,
  type LayoutAnimationAnimation,
  type ViewRef,
  type ViewStyle,
} from 'nsh';

/** Shared exponential deceleration curve matching Electron & NSH desktop motion. */
const SESSION_LIST_MOTION_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
/** Critically-damped native spring (~210ms settle, zero overshoot, preserves velocity across rapid deletes). */
const SESSION_LIST_SLIDE_SPRING = { stiffness: 420, damping: 38, mass: 1 } as const;
const SESSION_LIST_ENTER_OPACITY_MS = 180;
const SESSION_LIST_EXIT_FADE_MS = 130;
const SESSION_LIST_EXIT_LAYOUT_MS = 200;
const SESSION_LIST_EXIT_UNMOUNT_MS = 215;

/** Rows kept mounted for a native height collapse in one commit (twice that across rapid commits). */
const SESSION_LIST_MAX_EXITS = 3;
/** `'layout'` (`<Each>`) lists mount every row, so their bulk thresholds stay small (16 covers "show more"). */
const SESSION_LIST_MAX_LAYOUT_ENTERS = 16;
const SESSION_LIST_MAX_LAYOUT_ROWS = 300;
/** Virtualized lists only animate mounted cells, so long trees keep motion. */
const SESSION_LIST_MAX_VIRTUAL_ENTERS = 36;
const SESSION_LIST_MAX_VIRTUAL_ROWS = 2000;
const SESSION_LIST_MAX_ANIMATED_ROWS = 64;
/** Unmounted rows this close to the mounted window may mount during the same commit. */
const SESSION_LIST_PENDING_ROWS_BEFORE = 12;
const SESSION_LIST_PENDING_ROWS_AFTER = 48;

const PENDING_CUE_TTL_MS = 90;
const DEFAULT_ROW_STEP_PX = 40;
const MAX_FLIP_OFFSET_PX = 420;

export type SessionListExitMode = 'compositor' | 'layout' | 'collapse';

export type AnimatedListEntry<T> = {
  readonly key: string;
  readonly item: T;
  readonly exiting: boolean;
};

export type SessionListMotionOptions<T> = {
  /** Authoritative source rows. */
  items: () => readonly T[];
  /** Stable key per item (e.g. session id or `pin:${id}`). */
  keyOf: (item: T) => string;
  /**
   * Optional reset key (view mode, host/scope generation, filter, search query).
   * Changes clear all in-flight exits/motions and reset baselines with zero animation.
   */
  resetKey?: () => string;
  /**
   * Optional suppression predicate (e.g. active manual drag-to-reorder, post-drag lock, or hidden tab).
   * When true, updates commit immediately without motion.
   */
  disabled?: () => boolean;
  /**
   * Fallback row pitch in points for items not yet measured via `onLayout`.
   * Defaults to 40pt.
   */
  rowStep?: number | (() => number);
  /**
   * Vertical gap in points between non-collapsed rows (for `<Each>` containers with `gap`).
   * Defaults to 0.
   */
  rowGap?: number | (() => number);
  /**
   * Optional per-item fallback height estimator in points for rows not yet measured via `onLayout`.
   * Prevents first-frame FLIP offset errors in heterogeneous lists (e.g. headers, branches, task cards).
   */
  estimateHeight?: (item: T) => number;
  /**
   * Optional current scroll offset getter (in points) for virtualized `<List>`s.
   * When scrolled past 0, FLIP offsets mirror native `ListState::reorder` scroll anchoring so
   * stationary visible rows do not jump when rows above the viewport change.
   */
  scrollOffset?: () => number;
  /**
   * Exit animation strategy:
   * - `'compositor'` (for virtualized `<List>`): single-phase commit — removed row leaves immediately
   *   while surviving rows synchronously receive exact `-deltaY` native `AnimatedValue` offsets in the
   *   same commit turn and spring smoothly to rest (zero blank gap, zero two-stage hitch, zero 1-frame flash).
   * - `'layout'` (for `<Each>` card lists): exiting row collapses height to `0` once via node-scoped
   *   `ViewRef.animateLayout` + native compositor fade/scale so sibling rows and enclosing card borders
   *   contract together without clipping.
   * - `'collapse'` (for virtualized session `<List>`s): up to three removed rows that are all mounted and
   *   exitable collapse like `'layout'` (the removal stays visible even for the last row); any other
   *   change, such as folding a project, commits like `'compositor'`.
   */
  exitMode?: SessionListExitMode;
  /** Optional predicate restricting enter/reorder motion to specific items (e.g. skip empty placeholders). */
  canAnimateItem?: (item: T) => boolean;
  /** Optional predicate restricting exit presence retention in `'layout'` mode (defaults to `canAnimateItem`). */
  canExitItem?: (item: T) => boolean;
};

type RowBinding = {
  key: string;
  readonly translateY: AnimatedValue;
  readonly opacity: AnimatedValue;
  readonly scale: AnimatedValue;
  bias: number;
  slideSeq: number;
  dirty: boolean;
  onExitCollapse?: (animate: boolean) => void;
  onExitRestore?: (animate: boolean) => void;
};

export type SessionListMotionController<T> = {
  /** Rendered entries (includes brief exiting entries only in `'layout'` mode). */
  readonly entries: Accessor<readonly AnimatedListEntry<T>[]>;
  /** Records a row's natural laid-out height passively via `onLayout` (zero `measure()`, zero signals). */
  recordHeight(key: string, height: number): void;
  /** Registers a mounted row's native `AnimatedValue` channels for synchronous zero-flash updates. */
  bindRow(
    key: string,
    channels: {
      translateY: AnimatedValue;
      opacity: AnimatedValue;
      scale: AnimatedValue;
      onExitCollapse?: (animate: boolean) => void;
      onExitRestore?: (animate: boolean) => void;
    },
  ): () => void;
  /** Suppresses motion for the next source list commit (e.g. project fold/unfold or show-more pagination). */
  suppressNext(): void;
  /** Clears all exiting placeholders and resets baselines immediately. */
  reset(): void;
  readonly exitMode: SessionListExitMode;
};

type ExitingRecord<T> = {
  readonly key: string;
  readonly item: T;
  readonly anchorPrevKey: string | null;
  readonly originalIndex: number;
  timer: ReturnType<typeof setTimeout> | undefined;
};

type PendingMove = { readonly deltaY: number; readonly at: number };
type PendingEnter = { readonly offsetY: number; readonly at: number };

const LAYOUT_COLLAPSE_TRANSITION: LayoutAnimationAnimation = {
  type: 'bezier',
  bezier: SESSION_LIST_MOTION_EASE,
  duration: SESSION_LIST_EXIT_LAYOUT_MS,
};

function clampFlipOffset(deltaY: number): number {
  if (deltaY > MAX_FLIP_OFFSET_PX) return MAX_FLIP_OFFSET_PX;
  if (deltaY < -MAX_FLIP_OFFSET_PX) return -MAX_FLIP_OFFSET_PX;
  return deltaY;
}

function resetBindingVisuals(binding: RowBinding): void {
  binding.slideSeq += 1;
  if (!binding.dirty && binding.bias === 0) return;
  binding.bias = 0;
  binding.dirty = false;
  void binding.translateY.stop().catch(() => {});
  void binding.opacity.stop().catch(() => {});
  void binding.scale.stop().catch(() => {});
  binding.translateY.setOffset(0);
  binding.translateY.set(0);
  binding.opacity.set(1);
  binding.scale.set(1);
}

/**
 * Shared native-thread list motion controller for NSH desktop (`<List>`) and mobile (`<Each>`) session lists.
 *
 * - Passive `onLayout` height cache gives pixel-accurate prefix-sum FLIP offsets without calling `measure()`.
 * - Synchronous `AnimatedValue.setOffset` + native spring inside the same `batch()` as `entries.set()`
 *   eliminates 1-frame flashes, two-phase pauses, and replacement-row bounce when archiving/deleting.
 * - Native animation channels live on an inner `<View>` with a permanently static style object so dynamic
 *   outer props (hover/drag/collapse) never force a late transform rebind.
 * - Safe with `<List>` cell recycling, rapid consecutive archives/deletes, undo restore, bulk folds, and `reduceMotion`.
 *   Virtualized lists animate only mounted cells (plus a small pending window), however long the tree is.
 */
export function createSessionListMotion<T>(
  options: SessionListMotionOptions<T>,
): SessionListMotionController<T> {
  const exitMode: SessionListExitMode = options.exitMode ?? 'layout';
  const readRowStep = (): number => {
    const raw = typeof options.rowStep === 'function' ? options.rowStep() : (options.rowStep ?? DEFAULT_ROW_STEP_PX);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ROW_STEP_PX;
  };
  const readRowGap = (): number => {
    const raw = typeof options.rowGap === 'function' ? options.rowGap() : (options.rowGap ?? 0);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  };
  const readScrollOffset = (): number => {
    if (!options.scrollOffset) return 0;
    const raw = options.scrollOffset();
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  };
  const canAnimate = (item: T): boolean => (options.canAnimateItem ? options.canAnimateItem(item) : true);
  const canExit = (item: T): boolean => (options.canExitItem ? options.canExitItem(item) : canAnimate(item));
  const resolveItemHeight = (key: string, item: T | undefined, fallbackStep: number): number => {
    const measured = heights.get(key);
    if (measured !== undefined) return measured;
    if (item !== undefined && options.estimateHeight) {
      const est = options.estimateHeight(item);
      if (Number.isFinite(est) && est > 0) return est;
    }
    return fallbackStep;
  };

  const entries = signal<readonly AnimatedListEntry<T>[]>([]);
  const heights = new Map<string, number>();
  const bindings = new Map<string, RowBinding>();
  const pendingMoves = new Map<string, PendingMove>();
  const pendingEnters = new Map<string, PendingEnter>();
  const exiting = new Map<string, ExitingRecord<T>>();

  let initialized = false;
  let lastResetKey = options.resetKey ? untracked(options.resetKey) : '';
  let previousSourceItems: readonly T[] = [];
  let previousSourceKeys: string[] = [];
  let previousDisplayKeys: string[] = [];
  let previousCollapsedKeys: ReadonlySet<string> = new Set();
  let previousEntryByKey = new Map<string, AnimatedListEntry<T>>();
  let suppressNextCommit = false;
  let disposed = false;

  function clearAllExiting(): void {
    for (const rec of exiting.values()) {
      if (rec.timer !== undefined) clearTimeout(rec.timer);
      rec.timer = undefined;
    }
    exiting.clear();
  }

  function computePrefixY(
    keys: readonly string[],
    entryByKey: ReadonlyMap<string, AnimatedListEntry<T>>,
    fallbackStep: number,
    gap: number,
    collapsedKeys: ReadonlySet<string>,
  ): Map<string, number> {
    const positions = new Map<string, number>();
    let y = 0;
    let hasVisibleBefore = false;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (collapsedKeys.has(k)) {
        positions.set(k, y);
        continue;
      }
      if (hasVisibleBefore && gap > 0) y += gap;
      positions.set(k, y);
      y += resolveItemHeight(k, entryByKey.get(k)?.item, fallbackStep);
      hasVisibleBefore = true;
    }
    return positions;
  }

  function applySlideToBinding(binding: RowBinding, rawDeltaY: number): void {
    const deltaY = clampFlipOffset(rawDeltaY);
    if (Math.abs(deltaY) < 0.5) return;
    const seq = ++binding.slideSeq;
    // Preserve current position & velocity when consecutive archives/reorders interrupt an active slide.
    binding.dirty = true;
    binding.bias += deltaY;
    binding.translateY.setOffset(binding.bias);
    void binding.translateY
      .spring(-binding.bias, SESSION_LIST_SLIDE_SPRING)
      .then(result => {
        if (!disposed && result.finished && binding.slideSeq === seq) {
          if (binding.bias !== 0) {
            binding.bias = 0;
            binding.translateY.setOffset(0);
            binding.translateY.set(0);
          }
          binding.dirty = false;
        }
      })
      .catch(() => {});
  }

  function applyEnterToBinding(binding: RowBinding, offsetY: number): void {
    const seq = ++binding.slideSeq;
    binding.dirty = true;
    binding.bias = 0;
    void binding.translateY.stop().catch(() => {});
    void binding.opacity.stop().catch(() => {});
    void binding.scale.stop().catch(() => {});
    binding.translateY.setOffset(0);
    binding.opacity.set(0);
    binding.scale.set(0.985);
    binding.translateY.set(offsetY);
    void binding.opacity
      .timing(1, { duration: SESSION_LIST_ENTER_OPACITY_MS, easing: SESSION_LIST_MOTION_EASE })
      .then(result => {
        if (!disposed && result.finished && binding.slideSeq === seq && Math.abs(offsetY) < 0.5) {
          binding.dirty = false;
        }
      })
      .catch(() => {});
    void binding.scale.spring(1, SESSION_LIST_SLIDE_SPRING).catch(() => {});
    if (Math.abs(offsetY) >= 0.5) {
      void binding.translateY
        .spring(0, SESSION_LIST_SLIDE_SPRING)
        .then(result => {
          if (!disposed && result.finished && binding.slideSeq === seq) {
            binding.translateY.set(0);
            binding.dirty = false;
          }
        })
        .catch(() => {});
    }
  }

  function applyExitToBinding(binding: RowBinding): void {
    binding.slideSeq += 1;
    binding.dirty = true;
    binding.onExitCollapse?.(true);
    void binding.opacity.stop().catch(() => {});
    void binding.scale.stop().catch(() => {});
    void binding.opacity
      .timing(0, { duration: SESSION_LIST_EXIT_FADE_MS, easing: 'easeOut' })
      .catch(() => {});
    void binding.scale
      .timing(0.98, { duration: SESSION_LIST_EXIT_FADE_MS + 20, easing: 'easeOut' })
      .catch(() => {});
  }

  function pruneInactiveState(activeKeys: ReadonlySet<string>): void {
    for (const key of [...pendingMoves.keys()]) {
      if (!activeKeys.has(key)) pendingMoves.delete(key);
    }
    for (const key of [...pendingEnters.keys()]) {
      if (!activeKeys.has(key)) pendingEnters.delete(key);
    }
    // Keep height cache bounded while retaining measurements for all live rows.
    if (heights.size > Math.max(SESSION_LIST_MAX_LAYOUT_ROWS * 2, activeKeys.size * 2)) {
      for (const key of [...heights.keys()]) {
        if (!activeKeys.has(key)) heights.delete(key);
      }
    }
  }

  function makeEntry(key: string, item: T, isExiting: boolean): AnimatedListEntry<T> {
    const prev = previousEntryByKey.get(key);
    if (prev && prev.item === item && prev.exiting === isExiting) return prev;
    return { key, item, exiting: isExiting };
  }

  function buildDisplayEntries(
    liveItems: readonly T[],
    liveKeys: readonly string[],
  ): readonly AnimatedListEntry<T>[] {
    if (exiting.size === 0) {
      const current = untracked(entries);
      let same = current.length === liveItems.length;
      const next: AnimatedListEntry<T>[] = new Array(liveItems.length);
      for (let i = 0; i < liveItems.length; i++) {
        const entry = makeEntry(liveKeys[i], liveItems[i], false);
        next[i] = entry;
        if (same && current[i] !== entry) same = false;
      }
      return same ? current : next;
    }

    const result: AnimatedListEntry<T>[] = liveItems.map((item, i) => makeEntry(liveKeys[i], item, false));
    const sortedExiting = [...exiting.values()].sort((a, b) => a.originalIndex - b.originalIndex);
    for (const rec of sortedExiting) {
      let insertAt = -1;
      if (rec.anchorPrevKey !== null) {
        const anchorIdx = result.findIndex(e => e.key === rec.anchorPrevKey);
        if (anchorIdx >= 0) insertAt = anchorIdx + 1;
      }
      if (insertAt < 0) {
        insertAt = Math.max(0, Math.min(rec.originalIndex, result.length));
      }
      result.splice(insertAt, 0, makeEntry(rec.key, rec.item, true));
    }
    return result;
  }

  function commitDisplay(
    nextDisplay: readonly AnimatedListEntry<T>[],
    emitFlipSlides: boolean,
    skipKeys?: ReadonlySet<string>,
  ): void {
    const nextKeys = new Array<string>(nextDisplay.length);
    const nextEntryMap = new Map<string, AnimatedListEntry<T>>();
    const activeKeys = new Set<string>();
    const nextIndexByKey = new Map<string, number>();
    for (let i = 0; i < nextDisplay.length; i++) {
      const e = nextDisplay[i];
      nextKeys[i] = e.key;
      nextEntryMap.set(e.key, e);
      activeKeys.add(e.key);
      nextIndexByKey.set(e.key, i);
    }

    const maxRows = exitMode === 'layout' ? SESSION_LIST_MAX_LAYOUT_ROWS : SESSION_LIST_MAX_VIRTUAL_ROWS;
    const collapsedKeys = new Set(exiting.keys());
    const moves: Array<{ key: string; index: number; deltaY: number; rawDeltaY: number; oldIndex: number }> = [];
    const step = readRowStep();
    let oldFirstMounted = Number.POSITIVE_INFINITY;
    let oldLastMounted = Number.NEGATIVE_INFINITY;
    if (emitFlipSlides && previousDisplayKeys.length > 0 && nextDisplay.length <= maxRows) {
      const gap = readRowGap();
      const oldOffsets = computePrefixY(previousDisplayKeys, previousEntryByKey, step, gap, previousCollapsedKeys);
      const newOffsets = computePrefixY(nextKeys, nextEntryMap, step, gap, collapsedKeys);

      const oldIndexByKey = new Map<string, number>();
      for (let i = 0; i < previousDisplayKeys.length; i++) {
        const key = previousDisplayKeys[i];
        oldIndexByKey.set(key, i);
        if (bindings.has(key)) {
          if (i < oldFirstMounted) oldFirstMounted = i;
          oldLastMounted = i;
        }
      }

      // Mirror native `ListState::reorder` scroll anchoring when a virtualized `<List>` is scrolled past 0.
      let scrollDelta = 0;
      const currentScroll = exitMode !== 'layout' ? readScrollOffset() : 0;
      if (currentScroll > 0 && oldFirstMounted <= oldLastMounted) {
        let anchorKey: string | null = null;
        let fallbackMountedKey: string | null = null;
        for (let i = oldFirstMounted; i <= oldLastMounted; i++) {
          const k = previousDisplayKeys[i];
          if (!bindings.has(k) || previousCollapsedKeys.has(k) || collapsedKeys.has(k)) continue;
          const newIdx = nextIndexByKey.get(k);
          if (newIdx === undefined) continue;
          if (fallbackMountedKey === null) fallbackMountedKey = k;
          const prevNeighborIdx = i > 0 ? nextIndexByKey.get(previousDisplayKeys[i - 1]) : undefined;
          const nextNeighborIdx = i + 1 < previousDisplayKeys.length ? nextIndexByKey.get(previousDisplayKeys[i + 1]) : undefined;
          const stayed = (prevNeighborIdx !== undefined && prevNeighborIdx === newIdx - 1)
            || (nextNeighborIdx !== undefined && nextNeighborIdx === newIdx + 1)
            || (prevNeighborIdx === undefined && nextNeighborIdx === undefined);
          if (stayed) {
            anchorKey = k;
            break;
          }
        }
        const chosenAnchor = anchorKey ?? fallbackMountedKey;
        if (chosenAnchor !== null) {
          const oldAnchorY = oldOffsets.get(chosenAnchor);
          const newAnchorY = newOffsets.get(chosenAnchor);
          if (oldAnchorY !== undefined && newAnchorY !== undefined) {
            scrollDelta = Math.max(-currentScroll, newAnchorY - oldAnchorY);
          }
        }
      }

      for (let i = 0; i < nextDisplay.length; i++) {
        const e = nextDisplay[i];
        if (e.exiting || skipKeys?.has(e.key) || !canAnimate(e.item)) continue;
        const oldY = oldOffsets.get(e.key);
        const newY = newOffsets.get(e.key);
        if (oldY !== undefined && newY !== undefined) {
          const rawDeltaY = (oldY - newY) + scrollDelta;
          if (Math.abs(rawDeltaY) >= 0.5) {
            moves.push({
              key: e.key,
              index: i,
              deltaY: rawDeltaY,
              rawDeltaY,
              oldIndex: oldIndexByKey.get(e.key) ?? i,
            });
          }
        }
      }
    }

    let firstMounted = Number.POSITIVE_INFINITY;
    let lastMounted = Number.NEGATIVE_INFINITY;
    if (moves.length > 0) {
      for (let i = 0; i < nextKeys.length; i++) {
        if (!bindings.has(nextKeys[i])) continue;
        firstMounted = Math.min(firstMounted, i);
        lastMounted = i;
      }
    }

    previousDisplayKeys = nextKeys;
    previousCollapsedKeys = collapsedKeys;
    previousEntryByKey = nextEntryMap;

    const maxContiguousOffscreenSlide = step * 3;
    const subtleEnterOffset = Math.min(10, Math.max(6, Math.round(step * 0.2)));

    batch(() => {
      const now = Date.now();
      let animated = 0;
      for (const move of moves) {
        const binding = bindings.get(move.key);
        if (binding) {
          pendingMoves.delete(move.key);
          if (animated < SESSION_LIST_MAX_ANIMATED_ROWS) {
            animated += 1;
            applySlideToBinding(binding, move.deltaY);
          }
        } else if (
          move.index >= firstMounted - SESSION_LIST_PENDING_ROWS_BEFORE
          && move.index <= lastMounted + SESSION_LIST_PENDING_ROWS_AFTER
        ) {
          // Rows jumping from far offscreen into the viewport (e.g. background session bumped to top)
          // bind on the next turn; sliding them ±420px causes a 1-frame pop-in over unrelated cells.
          // Fade them in subtly instead, while preserving contiguous edge slides (e.g. uncovered neighbors).
          const jumpedFromFarOffscreen = exitMode !== 'layout'
            && Math.abs(move.rawDeltaY) > maxContiguousOffscreenSlide
            && (move.oldIndex < oldFirstMounted || move.oldIndex > oldLastMounted);
          if (jumpedFromFarOffscreen) {
            pendingMoves.delete(move.key);
            pendingEnters.set(move.key, {
              offsetY: move.rawDeltaY > 0 ? subtleEnterOffset : -subtleEnterOffset,
              at: now,
            });
          } else {
            pendingMoves.set(move.key, { deltaY: move.deltaY, at: now });
          }
        }
      }
      entries.set(nextDisplay);
      pruneInactiveState(activeKeys);
    });
  }

  function finishLayoutExit(key: string): void {
    if (disposed) return;
    const rec = exiting.get(key);
    if (!rec) return;
    if (rec.timer !== undefined) clearTimeout(rec.timer);
    rec.timer = undefined;
    exiting.delete(key);

    const nextDisplay = buildDisplayEntries(previousSourceItems, previousSourceKeys);
    // In layout mode, `animateLayout` already slid siblings into place; unmount cleanly with zero extra motion.
    commitDisplay(nextDisplay, false);
  }

  function resetImmediate(sourceItems: readonly T[]): void {
    clearAllExiting();
    pendingMoves.clear();
    pendingEnters.clear();
    for (const binding of bindings.values()) {
      binding.onExitRestore?.(false);
      resetBindingVisuals(binding);
    }

    const keys = sourceItems.map(options.keyOf);
    previousSourceItems = sourceItems;
    previousSourceKeys = keys;
    const nextDisplay = buildDisplayEntries(sourceItems, keys);
    commitDisplay(nextDisplay, false);
  }

  effect(() => {
    const nextResetKey = options.resetKey ? options.resetKey() : '';
    const nextItems = options.items();
    const isDisabled = (options.disabled?.() ?? false) || reduceMotion();

    untracked(() => {
      const resetChanged = nextResetKey !== lastResetKey;
      lastResetKey = nextResetKey;

      if (!initialized || resetChanged || isDisabled) {
        initialized = true;
        if (resetChanged) suppressNextCommit = false;
        resetImmediate(nextItems);
        return;
      }

      // Fast path: check identical keys in identical order BEFORE allocating any Set/Map.
      let sameOrder = nextItems.length === previousSourceKeys.length;
      const nextKeys = new Array<string>(nextItems.length);
      for (let i = 0; i < nextItems.length; i++) {
        const key = options.keyOf(nextItems[i]);
        nextKeys[i] = key;
        if (sameOrder && key !== previousSourceKeys[i]) {
          sameOrder = false;
        }
      }
      if (sameOrder) {
        previousSourceItems = nextItems;
        const nextDisplay = buildDisplayEntries(nextItems, nextKeys);
        if (nextDisplay !== untracked(entries)) {
          const nextEntryMap = new Map<string, AnimatedListEntry<T>>();
          for (const e of nextDisplay) nextEntryMap.set(e.key, e);
          previousEntryByKey = nextEntryMap;
          entries.set(nextDisplay);
        }
        return;
      }

      if (suppressNextCommit) {
        suppressNextCommit = false;
        resetImmediate(nextItems);
        return;
      }

      const nextKeySet = new Set(nextKeys);
      const prevKeySet = new Set(previousSourceKeys);
      const nextIndexByKey = new Map<string, number>();
      for (let i = 0; i < nextKeys.length; i++) {
        nextIndexByKey.set(nextKeys[i], i);
      }

      // Compute added & removed keys against previous authoritative source.
      const addedKeys: string[] = [];
      for (let i = 0; i < nextKeys.length; i++) {
        const key = nextKeys[i];
        if (!prevKeySet.has(key) && canAnimate(nextItems[i])) {
          addedKeys.push(key);
        }
      }

      const removedIndices: number[] = [];
      let survivingOrderUnchanged = true;
      let lastSurvivingNextIdx = -1;
      for (let i = 0; i < previousSourceKeys.length; i++) {
        const key = previousSourceKeys[i];
        const nextIdx = nextIndexByKey.get(key);
        if (nextIdx === undefined) {
          if (canExit(previousSourceItems[i])) {
            removedIndices.push(i);
          }
        } else {
          if (nextIdx < lastSurvivingNextIdx) survivingOrderUnchanged = false;
          lastSurvivingNextIdx = nextIdx;
        }
      }

      // Cancel exiting timers for any key restored back into source (e.g. undo delete / undo archive).
      const restoredKeys = new Set<string>();
      for (const key of nextKeys) {
        const rec = exiting.get(key);
        if (rec) {
          if (rec.timer !== undefined) clearTimeout(rec.timer);
          rec.timer = undefined;
          exiting.delete(key);
          restoredKeys.add(key);
        }
      }

      const totalAdded = addedKeys.length;
      const totalRemoved = removedIndices.length;
      const isBulkChange = exitMode === 'layout'
        ? totalAdded > SESSION_LIST_MAX_LAYOUT_ENTERS
          || totalRemoved > SESSION_LIST_MAX_EXITS
          || exiting.size + totalRemoved > SESSION_LIST_MAX_EXITS * 2
          || nextItems.length > SESSION_LIST_MAX_LAYOUT_ROWS
        // A full replacement is a new list; a large folder expand still animates (enters are capped below).
        : nextItems.length > SESSION_LIST_MAX_VIRTUAL_ROWS
          || (totalAdded > SESSION_LIST_MAX_EXITS && !previousSourceKeys.some(key => nextKeySet.has(key)));

      // An empty list filling up is a first load, not a user change.
      if (isBulkChange || previousSourceKeys.length === 0) {
        resetImmediate(nextItems);
        return;
      }

      const now = Date.now();
      const newlyExitingKeys = new Set<string>();
      const retainExits = exitMode === 'layout' || (
        exitMode === 'collapse'
        && totalAdded === 0
        && survivingOrderUnchanged
        && totalRemoved > 0
        && totalRemoved <= SESSION_LIST_MAX_EXITS
        && exiting.size + totalRemoved <= SESSION_LIST_MAX_EXITS * 2
        && previousSourceKeys.every(key => nextKeySet.has(key) || bindings.has(key))
        && previousSourceKeys.filter(key => !nextKeySet.has(key)).length === totalRemoved
      );

      if (retainExits) {
        // Collapse the exiting row smoothly via node-scoped `animateLayout`.
        for (const idx of removedIndices) {
          const key = previousSourceKeys[idx];
          const item = previousSourceItems[idx];
          let anchorPrevKey: string | null = null;
          for (let j = idx - 1; j >= 0; j--) {
            const candidate = previousSourceKeys[j];
            if (nextKeySet.has(candidate) || exiting.has(candidate)) {
              anchorPrevKey = candidate;
              break;
            }
          }
          const existingRec = exiting.get(key);
          if (existingRec?.timer !== undefined) clearTimeout(existingRec.timer);
          const rec: ExitingRecord<T> = {
            key,
            item,
            anchorPrevKey,
            originalIndex: idx,
            timer: setTimeout(() => finishLayoutExit(key), SESSION_LIST_EXIT_UNMOUNT_MS),
          };
          exiting.set(key, rec);
          newlyExitingKeys.add(key);
        }
      }

      previousSourceItems = nextItems;
      previousSourceKeys = nextKeys;

      const nextDisplay = buildDisplayEntries(nextItems, nextKeys);
      const enterKeys = new Set<string>([...addedKeys, ...restoredKeys]);
      const step = readRowStep();
      // When a replacement row fills in from the bottom during a delete, rise subtly (+8px);
      // when a brand-new row is prepended at the top, drop gently (-8px).
      const enterOffsetY =
        newlyExitingKeys.size > 0
          ? 0
          : totalRemoved > 0 && totalAdded > 0
            ? Math.min(10, Math.max(6, Math.round(step * 0.2)))
            : -Math.min(10, Math.max(6, Math.round(step * 0.2)));

      // `animateLayout` already moves sibling rows when a retained item exits or restores;
      // avoid stacking a conflicting `translateY` FLIP on top of the native layout animation.
      const emitFlipSlides = newlyExitingKeys.size === 0 && restoredKeys.size === 0;

      batch(() => {
        for (const key of newlyExitingKeys) {
          const binding = bindings.get(key);
          if (binding) applyExitToBinding(binding);
        }
        for (const key of restoredKeys) {
          const binding = bindings.get(key);
          if (binding) {
            binding.onExitRestore?.(true);
            applyEnterToBinding(binding, 0);
          } else {
            pendingEnters.set(key, { offsetY: 0, at: now });
          }
        }
        for (const key of addedKeys.slice(0, SESSION_LIST_MAX_VIRTUAL_ENTERS)) {
          const binding = bindings.get(key);
          if (binding) {
            applyEnterToBinding(binding, enterOffsetY);
          } else {
            pendingEnters.set(key, { offsetY: enterOffsetY, at: now });
          }
        }
        commitDisplay(nextDisplay, emitFlipSlides, enterKeys);
      });
    });
  });

  cleanup(() => {
    disposed = true;
    clearAllExiting();
    for (const binding of bindings.values()) {
      resetBindingVisuals(binding);
    }
    bindings.clear();
    pendingMoves.clear();
    pendingEnters.clear();
    heights.clear();
  });

  return {
    entries,
    exitMode,
    recordHeight(key: string, height: number): void {
      if (height > 0 && Number.isFinite(height) && heights.get(key) !== height) {
        heights.set(key, height);
      }
    },
    bindRow(key, channels): () => void {
      const binding: RowBinding = {
        key,
        translateY: channels.translateY,
        opacity: channels.opacity,
        scale: channels.scale,
        bias: 0,
        slideSeq: 0,
        dirty: false,
        onExitCollapse: channels.onExitCollapse,
        onExitRestore: channels.onExitRestore,
      };
      bindings.set(key, binding);

      const now = Date.now();
      const pendingEnter = pendingEnters.get(key);
      if (pendingEnter) {
        pendingEnters.delete(key);
        if (!reduceMotion() && now - pendingEnter.at <= PENDING_CUE_TTL_MS) {
          applyEnterToBinding(binding, pendingEnter.offsetY);
        }
      } else {
        const pendingMove = pendingMoves.get(key);
        if (pendingMove) {
          pendingMoves.delete(key);
          if (!reduceMotion() && now - pendingMove.at <= PENDING_CUE_TTL_MS) {
            applySlideToBinding(binding, pendingMove.deltaY);
          }
        }
      }

      return () => {
        if (bindings.get(key) === binding) {
          bindings.delete(key);
        }
        resetBindingVisuals(binding);
      };
    },
    suppressNext(): void {
      suppressNextCommit = true;
    },
    reset(): void {
      untracked(() => resetImmediate(options.items()));
    },
  };
}

export type SessionListAnimatedRowProps<T> = {
  controller: SessionListMotionController<T>;
  itemKey: () => string;
  exiting: () => boolean;
  /** Optional ref forwarded to the outer slot view (useful for drag geometry measurement). */
  slotRef?: (node: ViewRef | null) => void;
  /** Optional key-scoped slot binding callback (avoids a duplicate per-cell effect when recycling `<List>` rows). */
  onSlotBind?: (key: string, node: ViewRef | null) => void;
  /** Optional extra style applied to the outer container (e.g. drag translateY/opacity). */
  style?: () => ViewStyle | undefined;
  children: JSX.Element;
};

/**
 * Native-thread animated row wrapper paired with `createSessionListMotion`.
 *
 * Keeps native `AnimatedValue` transforms on a dedicated inner `<View>` whose style object
 * never changes identity, preventing 1-frame transform rebinds when outer hover/drag/collapse styles update.
 */
export function SessionListAnimatedRow<T>(props: SessionListAnimatedRowProps<T>): JSX.Element {
  const collapsible = props.controller.exitMode !== 'compositor';
  const translateY = createAnimatedValue(0);
  const opacity = createAnimatedValue(1);
  const scale = createAnimatedValue(1);
  const collapsed = signal(false);
  let slot: ViewRef | null = null;
  let boundKey: string | null = null;
  let unbindRow: (() => void) | null = null;

  // Permanently static style object: only binds native AnimatedValues, never recreated on reactive updates.
  const motionStyle: ViewStyle = {
    width: '100%',
    minWidth: 0,
    flexShrink: collapsible ? 0 : undefined,
    opacity,
    transform: [{ translateY }, { scale }],
  };

  const onExitCollapse = collapsible
    ? (animate: boolean) => {
        if (animate && !reduceMotion()) slot?.animateLayout(LAYOUT_COLLAPSE_TRANSITION);
        collapsed.set(true);
      }
    : undefined;

  const onExitRestore = collapsible
    ? (animate: boolean) => {
        if (!untracked(collapsed)) return;
        if (animate && !reduceMotion()) slot?.animateLayout(LAYOUT_COLLAPSE_TRANSITION);
        collapsed.set(false);
      }
    : undefined;

  function attachKey(nextKey: string): void {
    if (boundKey === nextKey) return;
    const prevKey = boundKey;
    if (prevKey !== null && slot) props.onSlotBind?.(prevKey, null);
    unbindRow?.();
    unbindRow = null;
    if (untracked(collapsed)) collapsed.set(false);
    boundKey = nextKey;
    unbindRow = props.controller.bindRow(nextKey, {
      translateY,
      opacity,
      scale,
      onExitCollapse,
      onExitRestore,
    });
    if (slot) props.onSlotBind?.(nextKey, slot);
  }

  // Synchronously bind initial key BEFORE returning JSX so frame 0 already carries any enter/slide offset.
  attachKey(untracked(props.itemKey));

  effect(() => {
    const key = props.itemKey();
    const isExiting = props.exiting();
    untracked(() => {
      if (key !== boundKey) {
        attachKey(key);
      }
      if (collapsible) {
        if (isExiting && !untracked(collapsed)) {
          if (!reduceMotion()) slot?.animateLayout(LAYOUT_COLLAPSE_TRANSITION);
          collapsed.set(true);
          opacity.set(0);
        } else if (!isExiting && untracked(collapsed)) {
          collapsed.set(false);
          opacity.set(1);
          scale.set(1);
        }
      }
    });
  });

  cleanup(() => {
    if (boundKey !== null && slot) props.onSlotBind?.(boundKey, null);
    unbindRow?.();
    unbindRow = null;
    boundKey = null;
    slot = null;
  });

  const handleLayout = (event: { bounds: { size: { height: number } } }) => {
    const h = event.bounds.size.height;
    const currentKey = untracked(props.itemKey);
    if (h > 0 && currentKey === boundKey && !untracked(props.exiting) && !untracked(collapsed)) {
      props.controller.recordHeight(currentKey, h);
    }
  };

  const handleSlotRef = (node: ViewRef | null) => {
    if (slot && slot !== node && boundKey !== null) {
      props.onSlotBind?.(boundKey, null);
    }
    slot = node;
    if (node && boundKey !== null) {
      props.onSlotBind?.(boundKey, node);
    }
    props.slotRef?.(node);
  };

  if (!collapsible) {
    return (
      <View
        ref={handleSlotRef}
        onLayout={handleLayout}
        style={{
          width: '100%',
          minWidth: 0,
          ...props.style?.(),
        }}
      >
        <View style={motionStyle}>{props.children}</View>
      </View>
    );
  }

  return (
    <View
      ref={handleSlotRef}
      onLayout={handleLayout}
      style={{
        width: '100%',
        minWidth: 0,
        ...props.style?.(),
        ...(collapsed() ? { height: 0, overflow: 'hidden' as const } : {}),
        pointerEvents: props.exiting() || collapsed() ? 'none' : undefined,
      }}
    >
      <View style={motionStyle}>{props.children}</View>
    </View>
  );
}
