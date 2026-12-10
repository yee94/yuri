export const DESKTOP_DOUBLE_CLICK_MS = 400;
export const DESKTOP_DOUBLE_CLICK_DISTANCE_PX = 8;

export type DesktopDoubleClickInput = {
  id: string;
  clickCount?: number;
  x?: number;
  y?: number;
  hasModifiers?: boolean;
  now?: number;
};

export type DesktopPointerPressLike = {
  clickCount?: number;
  pagePosition?: { x?: number; y?: number };
  modifiers?: {
    platform?: boolean;
    control?: boolean;
    alt?: boolean;
    shift?: boolean;
  };
};

export type DesktopDoubleClickDetector = {
  record(input: DesktopDoubleClickInput): boolean;
  reset(): void;
};

/**
 * Detects pointer double-clicks on desktop list rows (sessions and assistants) so
 * double-clicking opens the target in a floating Mini Chat window.
 * Prefers native OS `PressEvent.clickCount`, ignores keyboard / assistive activations
 * (`clickCount === 0`) and modified clicks, prevents cross-row misfires when a list
 * shifts between clicks, and provides a bounded time+distance fallback for runtimes
 * that always report `clickCount === 1`.
 */
export function createDesktopDoubleClickDetector(): DesktopDoubleClickDetector {
  let lastClick: { id: string; at: number; x: number; y: number } | null = null;

  return {
    record(input: DesktopDoubleClickInput): boolean {
      const now = input.now ?? Date.now();
      const x = typeof input.x === 'number' && Number.isFinite(input.x) ? input.x : Number.NaN;
      const y = typeof input.y === 'number' && Number.isFinite(input.y) ? input.y : Number.NaN;
      const clickCount = input.clickCount ?? 1;

      if (input.hasModifiers || clickCount === 0) {
        lastClick = null;
        return false;
      }

      if (clickCount >= 2) {
        if (clickCount % 2 !== 0) {
          lastClick = { id: input.id, at: now, x, y };
          return false;
        }
        const shiftedFromOtherRow =
          lastClick !== null &&
          lastClick.id !== input.id &&
          now - lastClick.at >= 0 &&
          now - lastClick.at <= DESKTOP_DOUBLE_CLICK_MS;
        if (shiftedFromOtherRow) {
          lastClick = { id: input.id, at: now, x, y };
          return false;
        }
        lastClick = null;
        return true;
      }

      if (
        lastClick !== null &&
        lastClick.id === input.id &&
        now - lastClick.at >= 0 &&
        now - lastClick.at <= DESKTOP_DOUBLE_CLICK_MS
      ) {
        const bothFinite =
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          Number.isFinite(lastClick.x) &&
          Number.isFinite(lastClick.y);
        const withinDistance =
          !bothFinite || Math.hypot(x - lastClick.x, y - lastClick.y) <= DESKTOP_DOUBLE_CLICK_DISTANCE_PX;
        if (withinDistance) {
          lastClick = null;
          return true;
        }
      }

      lastClick = { id: input.id, at: now, x, y };
      return false;
    },
    reset() {
      lastClick = null;
    },
  };
}

export function recordDesktopPressDoubleClick(
  detector: DesktopDoubleClickDetector,
  id: string,
  event: DesktopPointerPressLike,
  now?: number,
): boolean {
  return detector.record({
    id,
    clickCount: event.clickCount,
    x: event.pagePosition?.x,
    y: event.pagePosition?.y,
    hasModifiers: Boolean(
      event.modifiers?.platform ||
        event.modifiers?.control ||
        event.modifiers?.alt ||
        event.modifiers?.shift,
    ),
    now,
  });
}
