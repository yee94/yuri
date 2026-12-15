import { batch, cleanup, computed, signal, Storage, untracked, type ListRef } from 'nsh';
import { isRestartNotice } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { nativeMessageEntry, nativeMessageRole, type NativeBodyRow } from './transcript-body-model';

export const TURN_HANDLE_VIEWABILITY_CONFIG = Object.freeze({ itemVisibleThreshold: 0.01 });

export const TURN_HANDLE_UP_TRAVEL_PX = 88;
export const TURN_HANDLE_UP_FALLBACK_TRAVEL_PX = 150;
export const TURN_HANDLE_DOWN_TRAVEL_PX = 120;
export const TURN_HANDLE_DOWN_MIN_BOTTOM_DISTANCE_PX = 220;
export const TURN_HANDLE_TOP_HIDE_PX = 44;
export const TURN_HANDLE_BOTTOM_HIDE_PX = 44;
export const TURN_HANDLE_DWELL_MS = 2600;
export const TURN_HANDLE_HINT_MS = 1150;
export const TURN_HANDLE_HINT_EXIT_MS = 260;
export const TURN_HANDLE_HINT_MAX_SHOWS = 3;
export const TURN_HANDLE_HINT_STORAGE_KEY = 'yuri.mobile.turnHandleHintCount.v1';
export const TURN_HANDLE_HIGHLIGHT_MS = 900;
export const TURN_HANDLE_PROGRAMMATIC_GUARD_MS = 650;
export const TURN_HANDLE_USER_ROW_DEPTH_PX = 120;
export const TURN_HANDLE_MIN_CONTENT_RATIO = 1.35;
const TURN_HANDLE_OPPOSITE_RESET_PX = 24;
const TURN_HANDLE_MOMENTUM_IDLE_MS = 180;
const TURN_HANDLE_HEADER_GAP_PX = 12;

export type TurnHandleHintStorage = Readonly<{
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
}>;

type HintBudget = {
  consume: () => boolean;
};

let sharedDefaultHintBudget: HintBudget | undefined;

function parseStoredHintCount(raw: string | null, maxShows: number): number {
  if (raw === null) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.min(maxShows, parsed);
}

function createHintBudget(storage: TurnHandleHintStorage | null, maxShows: number): HintBudget {
  if (maxShows <= 0) return { consume: () => false };
  if (!storage) {
    let count = 0;
    return {
      consume() {
        if (count >= maxShows) return false;
        count += 1;
        return true;
      },
    };
  }
  let loaded = false;
  let count = maxShows;
  void storage
    .getItem(TURN_HANDLE_HINT_STORAGE_KEY)
    .then(raw => {
      count = parseStoredHintCount(raw, maxShows);
      loaded = true;
    })
    .catch(() => {
      count = maxShows;
      loaded = true;
    });
  return {
    consume() {
      if (!loaded || count >= maxShows) return false;
      count += 1;
      void storage.setItem(TURN_HANDLE_HINT_STORAGE_KEY, String(count)).catch(() => {});
      return true;
    },
  };
}

function resolveDefaultHintBudget(): HintBudget {
  const nativeStorage = Storage && typeof Storage.getItem === 'function' && typeof Storage.setItem === 'function'
    ? Storage
    : null;
  if (!nativeStorage) return createHintBudget(null, TURN_HANDLE_HINT_MAX_SHOWS);
  sharedDefaultHintBudget ??= createHintBudget(nativeStorage, TURN_HANDLE_HINT_MAX_SHOWS);
  return sharedDefaultHintBudget;
}

export type TurnHandleDirection = 'up' | 'down';

export type TurnAnchor = Readonly<{
  rowIndex: number;
  rowKey: string;
  turnOrdinal: number;
}>;

export type TurnAnchorIndex = Readonly<{
  anchors: readonly TurnAnchor[];
  rowIndexToAnchorPos: readonly number[];
}>;

export type PreviousTurnTarget = Readonly<{
  anchorPos: number;
  anchor: TurnAnchor;
  sameTurnStart: boolean;
}>;

export type TurnHandleScrollFrame = Readonly<{
  offset: { y: number };
  size: { height: number };
  contentSize: { height: number };
}>;

export type TurnHandleScrollObserver = Readonly<{
  onDragStart: (frame: { offset: { y: number } }) => void;
  onScroll: (frame: TurnHandleScrollFrame) => void;
  onScrollEnd: () => void;
  onMomentumEnd: () => void;
  reset: () => void;
}>;

type TurnHandleList = Pick<ListRef, 'scrollToIndex'> & Partial<Pick<ListRef, 'measureScrollPosition'>>;

export type ChatTurnHandleDeps = Readonly<{
  enabled: () => boolean;
  isAssistant: boolean;
  rows: () => readonly NativeBodyRow[];
  indexOfRow: (key: string) => number | undefined;
  listRef: () => TurnHandleList | null | undefined;
  headerTopInset: () => number;
  reduceMotion: () => boolean;
  resumeLatest: () => void;
  beforeJumpUp?: () => void;
  onPressFeedback?: () => void;
  hintStorage?: TurnHandleHintStorage | null;
  maxHintShows?: number;
  now?: () => number;
}>;

function isTurnAnchorRow(row: NativeBodyRow, isAssistant: boolean): boolean {
  if (isAssistant) return row.head.role === 'user' && row.head.contextRaw?.role !== 'peer';
  return nativeMessageRole(row.head) === 'user' && !isRestartNotice(nativeMessageEntry(row.head).info);
}

/** Projects displayed transcript rows into turn-start anchors and O(1) owning-turn lookup. */
export function buildTurnAnchorIndex(rows: readonly NativeBodyRow[], isAssistant: boolean): TurnAnchorIndex {
  const anchors: TurnAnchor[] = [];
  const rowIndexToAnchorPos: number[] = new Array(rows.length);
  let currentAnchorPos = -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (isTurnAnchorRow(row, isAssistant)) {
      currentAnchorPos = anchors.length;
      anchors.push({ rowIndex: i, rowKey: row.key, turnOrdinal: currentAnchorPos });
    }
    rowIndexToAnchorPos[i] = currentAnchorPos;
  }
  return { anchors, rowIndexToAnchorPos };
}

/**
 * Resolves the target turn for an upward jump:
 * - Rapid consecutive taps step deterministically one turn older (`chainedAnchorPos - 1`).
 * - Deep inside a long assistant reply (`rowIndex > owner.rowIndex`) jumps to this turn's prompt first.
 * - Deep inside a tall user prompt (`offset > 120`) aligns its top first; otherwise jumps to the prior turn.
 */
export function resolvePreviousTurnTarget(
  index: TurnAnchorIndex,
  position: { rowIndex: number; offset: number },
  chainedAnchorPos: number | null,
): PreviousTurnTarget | null {
  if (index.anchors.length === 0) return null;
  if (chainedAnchorPos !== null) {
    const clamped = Math.min(chainedAnchorPos, index.anchors.length - 1);
    if (clamped <= 0) return null;
    const prevPos = clamped - 1;
    return { anchorPos: prevPos, anchor: index.anchors[prevPos]!, sameTurnStart: false };
  }
  const clampedRow = Math.max(0, Math.min(index.rowIndexToAnchorPos.length - 1, position.rowIndex));
  const ownerPos = index.rowIndexToAnchorPos[clampedRow] ?? -1;
  if (ownerPos < 0) return null;
  const owner = index.anchors[ownerPos]!;
  if (clampedRow > owner.rowIndex) {
    return { anchorPos: ownerPos, anchor: owner, sameTurnStart: true };
  }
  if (clampedRow === owner.rowIndex) {
    if (position.offset > TURN_HANDLE_USER_ROW_DEPTH_PX) {
      return { anchorPos: ownerPos, anchor: owner, sameTurnStart: true };
    }
    if (ownerPos > 0) {
      const prevPos = ownerPos - 1;
      return { anchorPos: prevPos, anchor: index.anchors[prevPos]!, sameTurnStart: false };
    }
  }
  return null;
}

/**
 * Headless mobile turn-jump handle controller.
 * Keeps per-frame scroll handling allocation-free and O(1); signal updates fire only on state edges.
 */
export function createChatTurnHandleController(deps: ChatTurnHandleDeps) {
  const clock = deps.now ?? (() => Date.now());
  const hintBudget =
    deps.hintStorage !== undefined || deps.maxHintShows !== undefined
      ? createHintBudget(deps.hintStorage ?? null, deps.maxHintShows ?? TURN_HANDLE_HINT_MAX_SHOWS)
      : resolveDefaultHintBudget();
  const visible = signal(false);
  const direction = signal<TurnHandleDirection>('up');
  const hintVisible = signal(false);
  const hintMounted = signal(false);
  const highlightedRowKey = signal<string | null>(null);
  const visibleMinIndex = signal<number | null>(null);
  const chainedAnchorPos = signal<number | null>(null);

  const turnIndex = computed(() => buildTurnAnchorIndex(deps.rows(), deps.isAssistant));
  const totalTurns = computed(() => turnIndex().anchors.length);
  const currentAnchorPos = computed(() => {
    const idx = turnIndex();
    if (idx.anchors.length === 0) return -1;
    const chained = chainedAnchorPos();
    if (chained !== null) return Math.max(0, Math.min(idx.anchors.length - 1, chained));
    const minVisible = visibleMinIndex();
    if (minVisible !== null && minVisible >= 0 && minVisible < idx.rowIndexToAnchorPos.length) {
      const owner = idx.rowIndexToAnchorPos[minVisible]!;
      if (owner >= 0) return owner;
    }
    return idx.anchors.length - 1;
  });
  const displayTurn = computed(() => {
    const pos = currentAnchorPos();
    return pos >= 0 ? pos + 1 : 0;
  });
  const inReplyBody = computed(() => {
    const idx = turnIndex();
    const pos = currentAnchorPos();
    const minVisible = visibleMinIndex();
    if (pos < 0 || minVisible === null) return false;
    return minVisible > idx.anchors[pos]!.rowIndex;
  });
  const canJumpUp = computed(() => {
    const idx = turnIndex();
    if (idx.anchors.length === 0) return false;
    const chained = chainedAnchorPos();
    if (chained !== null) return chained > 0;
    return inReplyBody() || currentAnchorPos() > 0;
  });

  // Mutable scroll tracking stays outside signals for zero-overhead 120fps scroll ticks.
  let userScrollActive = false;
  let lastOffsetY: number | undefined;
  let lastContentHeight: number | undefined;
  let lastViewportHeight: number | undefined;
  let upwardTravel = 0;
  let downwardTravel = 0;
  let programmaticUntil = 0;
  let pressGeneration = 0;

  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  let hintUnmountTimer: ReturnType<typeof setTimeout> | undefined;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;
  let momentumIdleTimer: ReturnType<typeof setTimeout> | undefined;

  function clearDwell() {
    if (dwellTimer !== undefined) { clearTimeout(dwellTimer); dwellTimer = undefined; }
  }
  function clearHint() {
    if (hintTimer !== undefined) { clearTimeout(hintTimer); hintTimer = undefined; }
    if (hintUnmountTimer !== undefined) { clearTimeout(hintUnmountTimer); hintUnmountTimer = undefined; }
  }
  function clearHighlight() {
    if (highlightTimer !== undefined) { clearTimeout(highlightTimer); highlightTimer = undefined; }
  }
  function clearMomentumIdle() {
    if (momentumIdleTimer !== undefined) { clearTimeout(momentumIdleTimer); momentumIdleTimer = undefined; }
  }

  function scheduleHintUnmount() {
    if (hintUnmountTimer !== undefined) clearTimeout(hintUnmountTimer);
    hintUnmountTimer = setTimeout(() => {
      hintUnmountTimer = undefined;
      if (!untracked(hintVisible)) hintMounted.set(false);
    }, TURN_HANDLE_HINT_EXIT_MS);
  }

  function scheduleDwell() {
    clearDwell();
    dwellTimer = setTimeout(() => {
      dwellTimer = undefined;
      clearHint();
      batch(() => {
        visible.set(false);
        hintVisible.set(false);
        hintMounted.set(false);
      });
    }, TURN_HANDLE_DWELL_MS);
  }

  function wake(nextDir: TurnHandleDirection, showHint: boolean) {
    const wasVisible = untracked(visible);
    const dirChanged = untracked(direction) !== nextDir;
    const shouldShowHint = showHint && (!wasVisible || dirChanged) && hintBudget.consume();
    batch(() => {
      direction.set(nextDir);
      visible.set(true);
      if (shouldShowHint) {
        hintMounted.set(true);
        hintVisible.set(true);
      } else if (dirChanged && untracked(hintVisible)) {
        hintVisible.set(false);
      }
    });
    if (shouldShowHint) {
      clearHint();
      hintTimer = setTimeout(() => {
        hintTimer = undefined;
        hintVisible.set(false);
        scheduleHintUnmount();
      }, TURN_HANDLE_HINT_MS);
    } else if (dirChanged && untracked(hintMounted)) {
      clearHint();
      scheduleHintUnmount();
    }
    scheduleDwell();
  }

  function hide() {
    clearDwell();
    clearHint();
    clearMomentumIdle();
    upwardTravel = 0;
    downwardTravel = 0;
    userScrollActive = false;
    batch(() => {
      visible.set(false);
      hintVisible.set(false);
      hintMounted.set(false);
    });
  }

  function reset() {
    pressGeneration += 1;
    clearDwell();
    clearHint();
    clearHighlight();
    clearMomentumIdle();
    userScrollActive = false;
    lastOffsetY = undefined;
    lastContentHeight = undefined;
    lastViewportHeight = undefined;
    upwardTravel = 0;
    downwardTravel = 0;
    programmaticUntil = 0;
    batch(() => {
      visible.set(false);
      hintVisible.set(false);
      hintMounted.set(false);
      direction.set('up');
      highlightedRowKey.set(null);
      visibleMinIndex.set(null);
      chainedAnchorPos.set(null);
    });
  }

  function onDragStart(frame: { offset: { y: number } }) {
    if (!untracked(deps.enabled)) return;
    clearMomentumIdle();
    userScrollActive = true;
    lastOffsetY = Math.max(0, frame.offset.y);
    programmaticUntil = 0;
    if (untracked(chainedAnchorPos) !== null) chainedAnchorPos.set(null);
  }

  function onScroll(frame: TurnHandleScrollFrame) {
    const offsetY = Math.max(0, frame.offset.y);
    const viewportHeight = frame.size.height;
    const contentHeight = frame.contentSize.height;

    if (!untracked(deps.enabled) || viewportHeight <= 0) {
      lastOffsetY = offsetY;
      lastContentHeight = contentHeight;
      lastViewportHeight = viewportHeight;
      return;
    }

    const resized =
      lastContentHeight === undefined ||
      lastViewportHeight === undefined ||
      Math.abs(contentHeight - lastContentHeight) > 1 ||
      Math.abs(viewportHeight - lastViewportHeight) > 1;
    lastContentHeight = contentHeight;
    lastViewportHeight = viewportHeight;

    if (resized || lastOffsetY === undefined || clock() < programmaticUntil) {
      lastOffsetY = offsetY;
      return;
    }

    const delta = offsetY - lastOffsetY;
    lastOffsetY = offsetY;
    if (Math.abs(delta) < 0.5) return;

    const distanceFromBottom = Math.max(0, contentHeight - offsetY - viewportHeight);
    if (distanceFromBottom <= TURN_HANDLE_BOTTOM_HIDE_PX) {
      if (untracked(visible)) hide();
      else { upwardTravel = 0; downwardTravel = 0; }
      return;
    }

    if (offsetY <= TURN_HANDLE_TOP_HIDE_PX) {
      upwardTravel = 0;
      if (untracked(visible) && untracked(direction) === 'up') {
        hide();
        return;
      }
      if (delta < 0) return;
    }

    if (!userScrollActive) return;

    // Keep momentum window alive while inertial ticks continue arriving after finger lift.
    if (momentumIdleTimer !== undefined) {
      clearMomentumIdle();
      momentumIdleTimer = setTimeout(() => {
        momentumIdleTimer = undefined;
        userScrollActive = false;
      }, TURN_HANDLE_MOMENTUM_IDLE_MS);
    }

    if (contentHeight <= viewportHeight * TURN_HANDLE_MIN_CONTENT_RATIO) return;
    const idx = untracked(turnIndex);
    if (idx.anchors.length === 0) return;

    if (delta < 0) {
      upwardTravel += -delta;
      if (upwardTravel >= TURN_HANDLE_OPPOSITE_RESET_PX) downwardTravel = 0;
      const canUp = untracked(canJumpUp);
      if (!canUp) {
        upwardTravel = 0;
        if (untracked(visible) && untracked(direction) === 'up') hide();
        return;
      }
      const deepInReply = untracked(inReplyBody);
      const hasEarlierTurn = untracked(currentAnchorPos) > 0;
      const meetsIntent =
        upwardTravel >= TURN_HANDLE_UP_TRAVEL_PX &&
        (deepInReply || (hasEarlierTurn && upwardTravel >= TURN_HANDLE_UP_FALLBACK_TRAVEL_PX));
      if (meetsIntent) {
        wake('up', true);
      } else if (untracked(visible) && untracked(direction) === 'up') {
        scheduleDwell();
      }
      return;
    }

    downwardTravel += delta;
    if (downwardTravel >= TURN_HANDLE_OPPOSITE_RESET_PX) upwardTravel = 0;
    if (downwardTravel >= TURN_HANDLE_DOWN_TRAVEL_PX && distanceFromBottom > TURN_HANDLE_DOWN_MIN_BOTTOM_DISTANCE_PX) {
      wake('down', true);
    } else if (untracked(visible) && untracked(direction) === 'down') {
      scheduleDwell();
    }
  }

  function onScrollEnd() {
    if (!userScrollActive) return;
    clearMomentumIdle();
    momentumIdleTimer = setTimeout(() => {
      momentumIdleTimer = undefined;
      userScrollActive = false;
    }, TURN_HANDLE_MOMENTUM_IDLE_MS);
  }

  function onMomentumEnd() {
    clearMomentumIdle();
    userScrollActive = false;
  }

  function onViewableItemsChange(viewableKeys: readonly string[]) {
    if (viewableKeys.length === 0) return;
    let min = Infinity;
    for (let i = 0; i < viewableKeys.length; i++) {
      const idx = deps.indexOfRow(viewableKeys[i]!);
      if (idx !== undefined && idx >= 0 && idx < min) min = idx;
    }
    if (min !== Infinity && min !== untracked(visibleMinIndex)) {
      visibleMinIndex.set(min);
      if (untracked(visible) && untracked(direction) === 'up' && !untracked(canJumpUp)) {
        hide();
      }
    }
  }

  function flashHighlight(rowKey: string) {
    clearHighlight();
    highlightedRowKey.set(rowKey);
    highlightTimer = setTimeout(() => {
      highlightTimer = undefined;
      highlightedRowKey.set(null);
    }, TURN_HANDLE_HIGHLIGHT_MS);
  }

  async function press(): Promise<boolean> {
    if (!untracked(deps.enabled)) return false;

    if (untracked(direction) === 'down') {
      deps.onPressFeedback?.();
      programmaticUntil = clock() + TURN_HANDLE_PROGRAMMATIC_GUARD_MS;
      deps.resumeLatest();
      hide();
      return true;
    }

    const list = deps.listRef();
    if (!list) return false;
    const idx = untracked(turnIndex);
    if (idx.anchors.length === 0) return false;

    const gen = ++pressGeneration;
    const chained = untracked(chainedAnchorPos);
    let target: PreviousTurnTarget | null = null;

    if (chained !== null) {
      target = resolvePreviousTurnTarget(idx, { rowIndex: 0, offset: 0 }, chained);
    } else {
      let measured: { index: number; offset: number } | null = null;
      if (typeof list.measureScrollPosition === 'function') {
        try {
          measured = await list.measureScrollPosition();
        } catch {
          measured = null;
        }
      }
      if (gen !== pressGeneration || !untracked(deps.enabled)) return false;
      const latestIdx = untracked(turnIndex);
      const fallbackRow = untracked(visibleMinIndex) ?? Math.max(0, latestIdx.rowIndexToAnchorPos.length - 1);
      const pos = measured
        ? { rowIndex: measured.index, offset: measured.offset }
        : { rowIndex: fallbackRow, offset: 0 };
      target = resolvePreviousTurnTarget(latestIdx, pos, null);
    }

    if (!target) {
      hide();
      return false;
    }

    const listIndex = deps.indexOfRow(target.anchor.rowKey) ?? target.anchor.rowIndex;
    deps.onPressFeedback?.();
    deps.beforeJumpUp?.();
    userScrollActive = false;
    upwardTravel = 0;
    downwardTravel = 0;
    programmaticUntil = clock() + TURN_HANDLE_PROGRAMMATIC_GUARD_MS;
    chainedAnchorPos.set(target.anchorPos);
    list.scrollToIndex({
      index: listIndex,
      viewPosition: 0,
      viewOffset: Math.max(0, deps.headerTopInset()) + TURN_HANDLE_HEADER_GAP_PX,
      animated: !deps.reduceMotion(),
    });
    flashHighlight(target.anchor.rowKey);
    if (target.anchorPos === 0) hide();
    else wake('up', false);
    return true;
  }

  cleanup(reset);

  return Object.freeze({
    visible,
    direction,
    hintVisible,
    hintMounted,
    highlightedRowKey,
    displayTurn,
    totalTurns,
    canJumpUp,
    onDragStart,
    onScroll,
    onScrollEnd,
    onMomentumEnd,
    onViewableItemsChange,
    press,
    hide,
    reset,
    dispose: reset,
  });
}

export type ChatTurnHandleController = ReturnType<typeof createChatTurnHandleController>;
