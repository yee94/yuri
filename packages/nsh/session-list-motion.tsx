import {
  batch,
  cleanup,
  createMotion,
  effect,
  reduceMotion,
  signal,
  untracked,
  View,
  type Accessor,
  type JSX,
  type LayoutAnimationAnimation,
  type Signal,
  type ViewRef,
  type ViewStyle,
} from 'nsh';

/** Shared exponential deceleration curve matching Electron & NSH desktop motion. */
const SESSION_LIST_MOTION_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
const SESSION_LIST_REORDER_MS = 210;
const SESSION_LIST_ENTER_MS = 200;
const SESSION_LIST_EXIT_COMPOSITOR_MS = 120;
const SESSION_LIST_EXIT_LAYOUT_MS = 200;

/** Bulk thresholds: paging, search filtering, or large folds commit immediately without motion. */
const SESSION_LIST_MAX_PRESENCE_CHANGES = 3;
const SESSION_LIST_MAX_REORDER_ROWS = 300;
const SESSION_LIST_MAX_REORDER_MOVES = 28;

const CUE_STALE_MS = 160;
const DEFAULT_ROW_STEP_PX = 40;
const MAX_SLIDE_FLOOR_PX = 28;
const MAX_SLIDE_CEIL_PX = 96;
const SLIDE_MULTIPLIER = 2.2;

export type SessionListExitMode = 'compositor' | 'layout';

export type AnimatedListEntry<T> = {
  readonly key: string;
  readonly item: T;
  readonly exiting: boolean;
};

export type RowMotionCue =
  | { readonly seq: number; readonly at: number; readonly kind: 'enter'; readonly offsetY: number }
  | { readonly seq: number; readonly at: number; readonly kind: 'reorder'; readonly offsetY: number }
  | { readonly seq: number; readonly at: number; readonly kind: 'exit'; readonly mode: SessionListExitMode };

export type SessionListMotionOptions<T> = {
  /** Authoritative source rows. */
  items: () => readonly T[];
  /** Stable key per item (e.g. session id or `pin:${id}`). */
  keyOf: (item: T) => string;
  /**
   * Optional reset key (view mode, host/scope generation, filter, search query).
   * Changes clear all in-flight exits and reset position baselines with zero motion.
   */
  resetKey?: () => string;
  /**
   * Optional suppression predicate (e.g. active manual drag-to-reorder, post-drag lock, or hidden tab).
   * When true, updates commit immediately without motion.
   */
  disabled?: () => boolean;
  /**
   * Approximate row pitch in points used to derive zero-layout reorder slide distance.
   * Defaults to 40pt.
   */
  rowStep?: number | (() => number);
  /**
   * Exit animation strategy:
   * - `'compositor'` (for virtualized `<List>`): exiting row fades/slides out on the native
   *   compositor with zero height mutation, then removes cleanly while remaining rows glide up via GPU `translateY`.
   * - `'layout'` (for `<Each>` lists): exiting row collapses height to `0` once via node-scoped
   *   `ViewRef.animateLayout` + native fade-out so sibling rows and enclosing cards settle smoothly together.
   */
  exitMode?: SessionListExitMode;
  /** Optional predicate restricting enter/exit/reorder cues to specific items (e.g. skip empty placeholders). */
  canAnimateItem?: (item: T) => boolean;
  /** Optional predicate restricting exit presence retention to specific items (defaults to `canAnimateItem`). */
  canExitItem?: (item: T) => boolean;
};

export type SessionListMotionController<T> = {
  /** Rendered entries including brief exiting placeholders when presence exit is active. */
  readonly entries: Accessor<readonly AnimatedListEntry<T>[]>;
  /** Key-indexed O(1) cue reader so unchanged rows never wake up on sibling changes. */
  cueFor(key: string): RowMotionCue | null;
  /** Marks a cue sequence consumed so recycled `<List>` cells never replay historical cues. */
  consumeCue(key: string, seq: number): boolean;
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

const LAYOUT_COLLAPSE_TRANSITION: LayoutAnimationAnimation = {
  type: 'bezier',
  bezier: SESSION_LIST_MOTION_EASE,
  duration: SESSION_LIST_EXIT_LAYOUT_MS,
};

function clampSlideOffset(indexDelta: number, rowStep: number): number {
  const step = Number.isFinite(rowStep) && rowStep > 0 ? rowStep : DEFAULT_ROW_STEP_PX;
  const cap = Math.min(MAX_SLIDE_CEIL_PX, Math.max(MAX_SLIDE_FLOOR_PX, Math.round(step * SLIDE_MULTIPLIER)));
  const raw = Math.round(indexDelta * step);
  if (raw > cap) return cap;
  if (raw < -cap) return -cap;
  return raw;
}

/**
 * Shared native-thread list motion controller for NSH desktop (`<List>`) and mobile (`<Each>`) session lists.
 *
 * - Zero layout reads (`measure()` is never called).
 * - O(1) per-key cue signals so unchanged rows do zero work on unrelated updates.
 * - Safe with `<List>` cell recycling, undo restore during exit, rapid deletes, bulk folds, and `reduceMotion`.
 */
export function createSessionListMotion<T>(
  options: SessionListMotionOptions<T>,
): SessionListMotionController<T> {
  const exitMode: SessionListExitMode = options.exitMode ?? 'layout';
  const exitDurationMs = exitMode === 'compositor'
    ? SESSION_LIST_EXIT_COMPOSITOR_MS
    : SESSION_LIST_EXIT_LAYOUT_MS;
  const readRowStep = (): number => (typeof options.rowStep === 'function' ? options.rowStep() : (options.rowStep ?? DEFAULT_ROW_STEP_PX));
  const canAnimate = (item: T): boolean => (options.canAnimateItem ? options.canAnimateItem(item) : true);
  const canExit = (item: T): boolean => (options.canExitItem ? options.canExitItem(item) : canAnimate(item));

  const entries = signal<readonly AnimatedListEntry<T>[]>([]);
  const cueValues = new Map<string, RowMotionCue | null>();
  const cueSignals = new Map<string, Signal<RowMotionCue | null>>();
  const consumedSeqs = new Map<string, number>();
  const exiting = new Map<string, ExitingRecord<T>>();

  let initialized = false;
  let lastResetKey = options.resetKey ? untracked(options.resetKey) : '';
  let previousSourceItems: readonly T[] = [];
  let previousSourceKeys: string[] = [];
  let previousDisplayPositions = new Map<string, number>();
  let previousEntryByKey = new Map<string, AnimatedListEntry<T>>();
  let seqCounter = 0;
  let suppressNextCommit = false;
  let disposed = false;

  function setCue(key: string, cue: RowMotionCue | null): void {
    if (cue === null) {
      if (!cueValues.has(key)) return;
      cueValues.delete(key);
      cueSignals.get(key)?.set(null);
      return;
    }
    cueValues.set(key, cue);
    const sig = cueSignals.get(key);
    if (sig) sig.set(cue);
  }

  function clearAllExiting(): void {
    for (const rec of exiting.values()) {
      if (rec.timer !== undefined) clearTimeout(rec.timer);
      rec.timer = undefined;
    }
    exiting.clear();
  }

  function pruneStaleMaps(activeKeys: ReadonlySet<string>): void {
    for (const key of [...cueValues.keys()]) {
      if (!activeKeys.has(key)) {
        cueValues.delete(key);
        cueSignals.get(key)?.set(null);
      }
    }
    for (const key of [...cueSignals.keys()]) {
      if (!activeKeys.has(key)) cueSignals.delete(key);
    }
    for (const key of [...consumedSeqs.keys()]) {
      if (!activeKeys.has(key)) consumedSeqs.delete(key);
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
      const next: AnimatedListEntry<T>[] = new Array(liveItems.length);
      let same = entries().length === liveItems.length;
      const current = untracked(entries);
      for (let i = 0; i < liveItems.length; i++) {
        const entry = makeEntry(liveKeys[i], liveItems[i], false);
        next[i] = entry;
        if (same && current[i] !== entry) same = false;
      }
      return same ? current : next;
    }

    const result: AnimatedListEntry<T>[] = liveItems.map((item, i) => makeEntry(liveKeys[i], item, false));
    // Insert exiting items in ascending originalIndex order so multi-deletes keep stable relative slots.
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
    emitReorderFromDisplayShift: boolean,
    skipKeys?: ReadonlySet<string>,
  ): void {
    const nextPositions = new Map<string, number>();
    const nextEntryMap = new Map<string, AnimatedListEntry<T>>();
    const activeKeys = new Set<string>();
    for (let i = 0; i < nextDisplay.length; i++) {
      const e = nextDisplay[i];
      nextPositions.set(e.key, i);
      nextEntryMap.set(e.key, e);
      activeKeys.add(e.key);
    }

    const moves: Array<{ key: string; delta: number }> = [];
    if (
      emitReorderFromDisplayShift
      && nextDisplay.length <= SESSION_LIST_MAX_REORDER_ROWS
    ) {
      for (let i = 0; i < nextDisplay.length; i++) {
        const e = nextDisplay[i];
        if (e.exiting || skipKeys?.has(e.key) || !canAnimate(e.item)) continue;
        const oldIdx = previousDisplayPositions.get(e.key);
        if (oldIdx !== undefined && oldIdx !== i) {
          moves.push({ key: e.key, delta: oldIdx - i });
        }
      }
    }

    previousDisplayPositions = nextPositions;
    previousEntryByKey = nextEntryMap;

    batch(() => {
      if (moves.length > 0 && moves.length <= SESSION_LIST_MAX_REORDER_MOVES) {
        const step = readRowStep();
        const now = Date.now();
        for (const m of moves) {
          const offsetY = clampSlideOffset(m.delta, step);
          if (offsetY !== 0) {
            setCue(m.key, { seq: ++seqCounter, at: now, kind: 'reorder', offsetY });
          }
        }
      }
      entries.set(nextDisplay);
      pruneStaleMaps(activeKeys);
    });
  }

  function finishExit(key: string): void {
    if (disposed) return;
    const rec = exiting.get(key);
    if (!rec) return;
    if (rec.timer !== undefined) clearTimeout(rec.timer);
    rec.timer = undefined;
    exiting.delete(key);
    setCue(key, null);

    const nextDisplay = buildDisplayEntries(previousSourceItems, previousSourceKeys);
    // In layout mode, siblings already animated up via `animateLayout`; avoid double-sliding them.
    // In compositor mode (<List>), siblings stayed put during the fade and now glide up smoothly via GPU translateY.
    const shouldGlideSiblings = exitMode === 'compositor' && !reduceMotion() && !(options.disabled?.() ?? false);
    commitDisplay(nextDisplay, shouldGlideSiblings);
  }

  function resetImmediate(sourceItems: readonly T[]): void {
    clearAllExiting();
    cueValues.clear();
    for (const sig of cueSignals.values()) sig.set(null);
    consumedSeqs.clear();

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

      if (!initialized || resetChanged || suppressNextCommit || isDisabled) {
        initialized = true;
        suppressNextCommit = false;
        resetImmediate(nextItems);
        return;
      }

      const nextKeys = nextItems.map(options.keyOf);
      const nextKeySet = new Set(nextKeys);
      const prevKeySet = new Set(previousSourceKeys);

      // Fast path: identical keys in identical order — update item payloads only with zero motion work.
      let sameOrder = nextKeys.length === previousSourceKeys.length;
      if (sameOrder) {
        for (let i = 0; i < nextKeys.length; i++) {
          if (nextKeys[i] !== previousSourceKeys[i]) {
            sameOrder = false;
            break;
          }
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

      // Compute added & removed keys against previous authoritative source.
      const addedKeys: string[] = [];
      for (let i = 0; i < nextKeys.length; i++) {
        const key = nextKeys[i];
        if (!prevKeySet.has(key) && canAnimate(nextItems[i])) {
          addedKeys.push(key);
        }
      }

      const removedIndices: number[] = [];
      for (let i = 0; i < previousSourceKeys.length; i++) {
        const key = previousSourceKeys[i];
        if (!nextKeySet.has(key) && canExit(previousSourceItems[i])) {
          removedIndices.push(i);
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
      const isBulkChange =
        totalAdded > SESSION_LIST_MAX_PRESENCE_CHANGES
        || totalRemoved > SESSION_LIST_MAX_PRESENCE_CHANGES
        || exiting.size + totalRemoved > SESSION_LIST_MAX_PRESENCE_CHANGES * 2
        || nextItems.length > SESSION_LIST_MAX_REORDER_ROWS;

      if (isBulkChange) {
        resetImmediate(nextItems);
        return;
      }

      // Register newly removed items as briefly exiting placeholders in their previous visual slots.
      const now = Date.now();
      const newlyExitingKeys = new Set<string>();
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
          timer: setTimeout(() => finishExit(key), exitDurationMs),
        };
        exiting.set(key, rec);
        newlyExitingKeys.add(key);
      }

      previousSourceItems = nextItems;
      previousSourceKeys = nextKeys;

      const nextDisplay = buildDisplayEntries(nextItems, nextKeys);
      const enterKeys = new Set<string>([...addedKeys, ...restoredKeys]);
      const step = readRowStep();
      const enterOffsetY = -Math.min(12, Math.max(6, Math.round(step * 0.25)));

      batch(() => {
        for (const key of newlyExitingKeys) {
          setCue(key, { seq: ++seqCounter, at: now, kind: 'exit', mode: exitMode });
        }
        for (const key of enterKeys) {
          setCue(key, { seq: ++seqCounter, at: now, kind: 'enter', offsetY: enterOffsetY });
        }
        commitDisplay(nextDisplay, true, enterKeys);
      });
    });
  });

  cleanup(() => {
    disposed = true;
    clearAllExiting();
    cueValues.clear();
    cueSignals.clear();
    consumedSeqs.clear();
  });

  return {
    entries,
    exitMode,
    cueFor(key: string): RowMotionCue | null {
      let sig = cueSignals.get(key);
      if (!sig) {
        sig = signal<RowMotionCue | null>(cueValues.get(key) ?? null);
        cueSignals.set(key, sig);
      }
      return sig();
    },
    consumeCue(key: string, seq: number): boolean {
      const last = consumedSeqs.get(key) ?? 0;
      if (seq <= last) return false;
      consumedSeqs.set(key, seq);
      return true;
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
  /** Optional extra style applied to the outer container (e.g. drag translateY/opacity). */
  style?: () => ViewStyle | undefined;
  children: JSX.Element;
};

/**
 * Native-thread animated row wrapper paired with `createSessionListMotion`.
 *
 * - In `'compositor'` mode (virtualized `<List>`), renders a single `<View>` driven by native `createMotion()`
 *   and resets cleanly whenever a recycled cell binds to a new item key.
 * - In `'layout'` mode (`<Each>` lists), triggers node-scoped `slotRef.animateLayout` once on exit collapse
 *   while fading content on the native compositor, so sibling rows and enclosing cards move in lockstep.
 */
export function SessionListAnimatedRow<T>(props: SessionListAnimatedRowProps<T>): JSX.Element {
  const motion = createMotion();
  const collapsed = signal(false);
  let slot: ViewRef | null = null;
  let lastKey = untracked(props.itemKey);

  effect(() => {
    const key = props.itemKey();
    const isExiting = props.exiting();
    const cue = props.controller.cueFor(key);

    untracked(() => {
      // Cell recycled to another item inside `<List>`: immediately discard any prior item's motion.
      if (key !== lastKey) {
        lastKey = key;
        motion.stop();
        motion.reset();
        if (untracked(collapsed)) collapsed.set(false);
      }

      if (reduceMotion()) {
        motion.stop();
        motion.reset();
        if (props.controller.exitMode === 'layout') collapsed.set(isExiting);
        return;
      }

      if (cue && props.controller.consumeCue(key, cue.seq)) {
        const fresh = Date.now() - cue.at <= CUE_STALE_MS;
        if (!fresh && cue.kind !== 'exit') return;

        if (cue.kind === 'reorder') {
          motion.stop();
          motion.opacity.set(1);
          motion.translateX.set(0);
          motion.scale.set(1);
          void motion.play(
            {
              keyframes: [
                { translateY: cue.offsetY },
                { translateY: 0 },
              ],
            },
            { duration: SESSION_LIST_REORDER_MS, easing: SESSION_LIST_MOTION_EASE },
          );
          return;
        }

        if (cue.kind === 'enter') {
          if (untracked(collapsed)) {
            slot?.animateLayout(LAYOUT_COLLAPSE_TRANSITION);
            collapsed.set(false);
          }
          motion.stop();
          motion.translateX.set(0);
          void motion.play(
            {
              keyframes: [
                { opacity: 0, translateY: cue.offsetY, scale: 0.98 },
                { opacity: 1, translateY: 0, scale: 1 },
              ],
            },
            { duration: SESSION_LIST_ENTER_MS, easing: SESSION_LIST_MOTION_EASE },
          );
          return;
        }

        if (cue.kind === 'exit') {
          motion.stop();
          if (cue.mode === 'layout') {
            slot?.animateLayout(LAYOUT_COLLAPSE_TRANSITION);
            collapsed.set(true);
            void motion.play(
              {
                keyframes: [
                  { opacity: 1, scale: 1 },
                  { opacity: 0, scale: 0.98 },
                ],
              },
              { duration: Math.min(160, SESSION_LIST_EXIT_LAYOUT_MS), easing: 'easeOut' },
            );
          } else {
            void motion.play(
              {
                keyframes: [
                  { opacity: 1, translateX: 0, scale: 1 },
                  { opacity: 0, translateX: -10, scale: 0.98 },
                ],
              },
              { duration: SESSION_LIST_EXIT_COMPOSITOR_MS, easing: 'easeOut' },
            );
          }
          return;
        }
      }

      // Keep exiting visual state coherent if a recycled cell rebinds mid-exit.
      if (isExiting) {
        if (props.controller.exitMode === 'layout') collapsed.set(true);
        motion.opacity.set(0);
      } else if (untracked(collapsed)) {
        collapsed.set(false);
        motion.reset();
      }
    });
  });

  cleanup(() => {
    motion.stop();
    slot = null;
  });

  if (props.controller.exitMode === 'compositor') {
    return (
      <View
        ref={node => {
          slot = node;
          props.slotRef?.(node);
        }}
        style={{
          width: '100%',
          minWidth: 0,
          pointerEvents: props.exiting() ? 'none' : undefined,
          ...props.style?.(),
          ...motion.style,
        }}
      >
        {props.children}
      </View>
    );
  }

  return (
    <View
      ref={node => {
        slot = node;
        props.slotRef?.(node);
      }}
      style={{
        width: '100%',
        minWidth: 0,
        ...props.style?.(),
        ...(collapsed() ? { height: 0, overflow: 'hidden' as const } : {}),
        pointerEvents: props.exiting() || collapsed() ? 'none' : undefined,
      }}
    >
      <View style={{ flexShrink: 0, width: '100%', minWidth: 0, ...motion.style }}>
        {props.children}
      </View>
    </View>
  );
}
