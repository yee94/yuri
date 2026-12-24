import { LONG_PRESS_MS, TAP_MAX_MS, isDoubleTap } from '../touch-gestures/tap';
import type { DesktopInput } from './input';

type Point = { x: number; y: number };
export type DesktopViewport = { width: number; height: number; remoteWidth: number; remoteHeight: number };
export type DesktopTransform = { scale: number; x: number; y: number };
export type DesktopInteractionMode = 'trackpad' | 'drag' | 'cursor';
export type DesktopCursorState = { x: number; y: number; pressed: boolean };
export type DesktopHapticKind = 'click' | 'press' | 'release';
export type DesktopGestureInput =
  | DesktopInput
  | { type: 'scroll'; dx: number; dy: number; x?: number; y?: number };
export const INITIAL_DESKTOP_TRANSFORM: DesktopTransform = { scale: 1, x: 0, y: 0 };

const TAP_HALF_DRAG_MS = 380;
const TAP_HALF_DRAG_HOLD_MS = 200;
const TRACKPAD_TAP_SLOP_PX = 10;
const TAP_HALF_DRAG_MOVE_PX = 10;
const TWO_FINGER_DISAMBIGUATION_PX = 12;
const EDGE_FOLLOW_MARGIN_PX = 32;
const SCROLL_SCALE = 2.5;
const INERTIA_INTERVAL_MS = 16;
const INERTIA_MIN_SPEED_PX_PER_MS = 0.18;
const INERTIA_STOP_SPEED_PX_PER_MS = 0.03;
const INERTIA_DECAY = 0.88;
const INERTIA_MAX_TICKS = 30;
const CLICK_PULSE_MS = 90;

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const clampScroll = (v: number) => Math.max(-1000, Math.min(1000, Math.round(v)));

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Screens-style relative trackpad acceleration: low gain for fine aiming, smooth boost on fast flicks. */
export function trackpadGain(frameWidth: number, speedPxPerMs: number): number {
  const widthScale = Math.max(0.85, Math.min(2.2, (Number.isFinite(frameWidth) && frameWidth > 0 ? frameWidth : 1280) / 1280));
  const accel = smoothstep(0.12, 1.4, Math.max(0, Number.isFinite(speedPxPerMs) ? speedPxPerMs : 0));
  return (0.9 + accel * 2.4) * widthScale;
}

function fit(view: DesktopViewport) {
  const ratio = Math.min(view.width / view.remoteWidth, view.height / view.remoteHeight);
  const width = view.remoteWidth * ratio, height = view.remoteHeight * ratio;
  return { width, height, x: (view.width - width) / 2, y: (view.height - height) / 2 };
}

export function desktopPoint(point: Point, view: DesktopViewport, transform: DesktopTransform): Point | null {
  if (view.width <= 0 || view.height <= 0 || view.remoteWidth <= 0 || view.remoteHeight <= 0) return null;
  const fitted = fit(view);
  const x = ((point.x - transform.x) / transform.scale - fitted.x) / fitted.width;
  const y = ((point.y - transform.y) / transform.scale - fitted.y) / fitted.height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}

/** Inverse of `desktopPoint`: projects normalized remote cursor coordinates into viewport coordinates. */
export function projectDesktopCursor(cursor: Point, view: DesktopViewport, transform: DesktopTransform): Point | null {
  if (view.width <= 0 || view.height <= 0 || view.remoteWidth <= 0 || view.remoteHeight <= 0) return null;
  const fitted = fit(view);
  return {
    x: (fitted.x + clamp01(cursor.x) * fitted.width) * transform.scale + transform.x,
    y: (fitted.y + clamp01(cursor.y) * fitted.height) * transform.scale + transform.y,
  };
}

export function clampDesktopTransform(value: DesktopTransform, view: DesktopViewport, minimumScale = 1): DesktopTransform {
  const scale = Math.max(minimumScale, Math.min(5, value.scale));
  const fitted = fit(view);
  const clamp = (offset: number, start: number, size: number, viewport: number) => size * scale <= viewport
    ? (viewport - size * scale) / 2 - start * scale
    : Math.max(viewport - (start + size) * scale, Math.min(-start * scale, offset));
  return { scale, x: clamp(value.x, fitted.x, fitted.width, view.width), y: clamp(value.y, fitted.y, fitted.height, view.height) };
}

type TwoFingerState = {
  startMid: Point;
  lastMid: Point;
  startDist: number;
  downAt: number;
  lastAt: number;
  intent: 'undecided' | 'scroll' | 'pinch';
  vx: number;
  vy: number;
  maxMove: number;
  cancelled: boolean;
};

export function createDesktopGestures(options: {
  viewport: () => DesktopViewport;
  send: (input: DesktopGestureInput) => void;
  apply: (transform: DesktopTransform, settle?: boolean) => void;
  mode: () => DesktopInteractionMode;
  onCursorChange?: (cursor: DesktopCursorState) => void;
  onHaptic?: (kind: DesktopHapticKind) => void;
  now?: () => number;
}) {
  const now = () => (options.now ? options.now() : Date.now());
  const pointers = new Map<number, Point>();
  let transform = { ...INITIAL_DESKTOP_TRANSFORM };
  let cursor: Point = { x: 0.5, y: 0.5 };
  let cursorPressed = false;
  let start: Point | null = null;
  let previous: Point | null = null;
  let dragging = false;
  let moved = false;
  let multi = false;
  let contextClicked = false;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let tapHoldTimer: ReturnType<typeof setTimeout> | undefined;
  let pulseTimer: ReturnType<typeof setTimeout> | undefined;
  let inertiaTimer: ReturnType<typeof setInterval> | undefined;
  let lastTap: { x: number; y: number; time: number } | null = null;
  let lastSingleTapAt = 0;
  let tapHoldPending = false;
  let tapHoldDrag = false;
  let emaSpeed = 0;
  let lastMoveAt = 0;
  let downAt = 0;
  let pinch: { midpoint: Point; distance: number; transform: DesktopTransform } | null = null;
  let twoFinger: TwoFingerState | null = null;

  const emitCursor = () => {
    options.onCursorChange?.({ x: cursor.x, y: cursor.y, pressed: cursorPressed });
  };
  const stopPulse = () => {
    if (pulseTimer !== undefined) {
      clearTimeout(pulseTimer);
      pulseTimer = undefined;
    }
  };
  const triggerClickPulse = () => {
    stopPulse();
    cursorPressed = true;
    emitCursor();
    pulseTimer = setTimeout(() => {
      pulseTimer = undefined;
      if (!tapHoldDrag) {
        cursorPressed = false;
        emitCursor();
      }
    }, CLICK_PULSE_MS);
  };
  const stopInertia = () => {
    if (inertiaTimer !== undefined) {
      clearInterval(inertiaTimer);
      inertiaTimer = undefined;
    }
  };
  const startScrollInertia = (vx0: number, vy0: number) => {
    stopInertia();
    let vx = vx0;
    let vy = vy0;
    let ticks = 0;
    inertiaTimer = setInterval(() => {
      ticks += 1;
      vx *= INERTIA_DECAY;
      vy *= INERTIA_DECAY;
      if (ticks > INERTIA_MAX_TICKS || Math.hypot(vx, vy) < INERTIA_STOP_SPEED_PX_PER_MS) {
        stopInertia();
        return;
      }
      const dx = clampScroll(vx * INERTIA_INTERVAL_MS * SCROLL_SCALE);
      const dy = clampScroll(vy * INERTIA_INTERVAL_MS * SCROLL_SCALE);
      if (dx === 0 && dy === 0) {
        stopInertia();
        return;
      }
      options.send({ type: 'scroll', dx, dy, x: cursor.x, y: cursor.y });
    }, INERTIA_INTERVAL_MS);
  };
  const release = () => {
    if (dragging) options.send({ type: 'release' });
    dragging = false;
    if (tapHoldDrag || cursorPressed) {
      tapHoldDrag = false;
      stopPulse();
      cursorPressed = false;
      emitCursor();
    }
  };
  const snapToFit = () => {
    if (transform.scale === 1 && transform.x === 0 && transform.y === 0) return;
    transform = { ...INITIAL_DESKTOP_TRANSFORM }; options.apply(transform, true);
  };
  const autoFollowCursorEdge = (view: DesktopViewport) => {
    if (transform.scale <= 1) return;
    const screen = projectDesktopCursor(cursor, view, transform);
    if (!screen) return;
    const marginX = Math.min(EDGE_FOLLOW_MARGIN_PX, view.width / 4);
    const marginY = Math.min(EDGE_FOLLOW_MARGIN_PX, view.height / 4);
    let panDx = 0;
    let panDy = 0;
    if (screen.x < marginX) panDx = marginX - screen.x;
    else if (screen.x > view.width - marginX) panDx = view.width - marginX - screen.x;
    if (screen.y < marginY) panDy = marginY - screen.y;
    else if (screen.y > view.height - marginY) panDy = view.height - marginY - screen.y;
    if (panDx === 0 && panDy === 0) return;
    const next = clampDesktopTransform({ ...transform, x: transform.x + panDx, y: transform.y + panDy }, view);
    if (next.x !== transform.x || next.y !== transform.y) {
      transform = next;
      options.apply(transform);
    }
  };
  const clampCursorIntoViewport = (view: DesktopViewport) => {
    if (transform.scale <= 1 || view.width <= 0 || view.height <= 0 || view.remoteWidth <= 0 || view.remoteHeight <= 0) return;
    const fitted = fit(view);
    const minX = clamp01(((0 - transform.x) / transform.scale - fitted.x) / fitted.width);
    const maxX = clamp01(((view.width - transform.x) / transform.scale - fitted.x) / fitted.width);
    const minY = clamp01(((0 - transform.y) / transform.scale - fitted.y) / fitted.height);
    const maxY = clamp01(((view.height - transform.y) / transform.scale - fitted.y) / fitted.height);
    const nx = Math.max(minX, Math.min(maxX, cursor.x));
    const ny = Math.max(minY, Math.min(maxY, cursor.y));
    if (nx !== cursor.x || ny !== cursor.y) {
      cursor = { x: nx, y: ny };
      emitCursor();
      options.send({ type: 'pointer', action: 'move', x: cursor.x, y: cursor.y });
    }
  };
  const clearTapHoldTimer = () => {
    if (tapHoldTimer !== undefined) {
      clearTimeout(tapHoldTimer);
      tapHoldTimer = undefined;
    }
  };
  const engageTapHoldDrag = () => {
    clearTapHoldTimer();
    if (!tapHoldPending || tapHoldDrag) return;
    tapHoldPending = false;
    tapHoldDrag = true;
    dragging = true;
    stopPulse();
    cursorPressed = true;
    emitCursor();
    options.onHaptic?.('press');
    options.send({ type: 'pointer', action: 'down', x: cursor.x, y: cursor.y });
  };
  const cancel = () => {
    clearTimeout(hold);
    clearTapHoldTimer();
    stopPulse();
    stopInertia();
    release();
    pointers.clear();
    pinch = null;
    twoFinger = null;
    start = previous = null;
    multi = false;
    tapHoldPending = false;
    tapHoldDrag = false;
    lastTap = null;
    lastSingleTapAt = 0;
    if (transform.scale <= 1) snapToFit();
  };
  const measure = () => {
    const [a, b] = [...pointers.values()];
    return { midpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  };
  const applyPinch = () => {
    if (!pinch) return;
    const { midpoint, distance } = measure();
    const scale = Math.max(0.5, Math.min(5, pinch.transform.scale * distance / pinch.distance));
    const ratio = scale / pinch.transform.scale;
    transform = clampDesktopTransform({
      scale,
      x: midpoint.x - (pinch.midpoint.x - pinch.transform.x) * ratio,
      y: midpoint.y - (pinch.midpoint.y - pinch.transform.y) * ratio,
    }, options.viewport(), 0.5);
    options.apply(transform);
  };

  const gestures = {
    cursor(): DesktopCursorState {
      return { x: cursor.x, y: cursor.y, pressed: cursorPressed };
    },
    setCursor(point: Point) {
      cursor = { x: clamp01(point.x), y: clamp01(point.y) };
      emitCursor();
    },
    down(id: number, point: Point) {
      if (pointers.size >= 2) return;
      stopInertia();
      pointers.set(id, point);
      const currentMode = options.mode();
      const timestamp = now();
      if (pointers.size === 1) {
        start = previous = point; moved = false; multi = false; contextClicked = false;
        downAt = timestamp;
        lastMoveAt = timestamp;
        emaSpeed = 0;
        if (currentMode === 'trackpad') {
          clearTapHoldTimer();
          tapHoldPending = lastSingleTapAt > 0 && timestamp - lastSingleTapAt <= TAP_HALF_DRAG_MS;
          tapHoldDrag = false;
          if (tapHoldPending) {
            tapHoldTimer = setTimeout(() => {
              tapHoldTimer = undefined;
              if (!multi && pointers.size === 1) engageTapHoldDrag();
            }, TAP_HALF_DRAG_HOLD_MS);
          }
        } else {
          clearTapHoldTimer();
          tapHoldPending = false;
          tapHoldDrag = false;
        }
        if (currentMode === 'cursor') hold = setTimeout(() => {
          const remote = desktopPoint(point, options.viewport(), transform);
          if (remote && !moved && !multi) { options.onHaptic?.('click'); options.send({ type: 'pointer', action: 'right', ...remote }); contextClicked = true; }
        }, LONG_PRESS_MS + 50);
      }
      if (pointers.size === 2) {
        clearTimeout(hold);
        clearTapHoldTimer();
        multi = true;
        lastTap = null;
        lastSingleTapAt = 0;
        tapHoldPending = false;
        release();
        const m = measure();
        if (currentMode === 'trackpad') {
          pinch = null;
          twoFinger = {
            startMid: m.midpoint,
            lastMid: m.midpoint,
            startDist: m.distance,
            downAt: timestamp,
            lastAt: timestamp,
            intent: 'undecided',
            vx: 0,
            vy: 0,
            maxMove: 0,
            cancelled: false,
          };
        } else {
          pinch = { ...m, transform: { ...transform } };
        }
      }
    },
    move(id: number, point: Point) {
      if (!pointers.has(id)) return;
      pointers.set(id, point);
      const currentMode = options.mode();
      if (pointers.size === 2) {
        if (currentMode === 'trackpad' && twoFinger) {
          const m = measure();
          const timestamp = now();
          const travel = Math.hypot(m.midpoint.x - twoFinger.startMid.x, m.midpoint.y - twoFinger.startMid.y);
          const spread = Math.abs(m.distance - twoFinger.startDist);
          twoFinger.maxMove = Math.max(twoFinger.maxMove, travel, spread);
          if (twoFinger.intent === 'undecided' && (spread >= TWO_FINGER_DISAMBIGUATION_PX || travel >= TWO_FINGER_DISAMBIGUATION_PX)) {
            if (spread >= TWO_FINGER_DISAMBIGUATION_PX && spread >= travel) {
              twoFinger.intent = 'pinch';
              pinch = { midpoint: m.midpoint, distance: m.distance, transform: { ...transform } };
            } else {
              twoFinger.intent = 'scroll';
            }
          }
          if (twoFinger.intent === 'pinch') {
            applyPinch();
          } else if (twoFinger.intent === 'scroll') {
            const mdx = m.midpoint.x - twoFinger.lastMid.x;
            const mdy = m.midpoint.y - twoFinger.lastMid.y;
            const dt = Math.max(1, timestamp - twoFinger.lastAt);
            twoFinger.vx = twoFinger.vx * 0.5 + (mdx / dt) * 0.5;
            twoFinger.vy = twoFinger.vy * 0.5 + (mdy / dt) * 0.5;
            const dx = clampScroll(mdx * SCROLL_SCALE);
            const dy = clampScroll(mdy * SCROLL_SCALE);
            if (dx !== 0 || dy !== 0) {
              options.send({ type: 'scroll', dx, dy, x: cursor.x, y: cursor.y });
            }
          }
          twoFinger.lastMid = m.midpoint;
          twoFinger.lastAt = timestamp;
          return;
        }
        if (pinch) {
          applyPinch();
          return;
        }
      }
      if (multi || contextClicked || !start || !previous) return;
      const moveSlop = currentMode === 'trackpad'
        ? (tapHoldPending ? TAP_HALF_DRAG_MOVE_PX : TRACKPAD_TAP_SLOP_PX)
        : 10;
      if (Math.hypot(point.x - start.x, point.y - start.y) > moveSlop) {
        if (!moved && currentMode === 'trackpad') {
          if (tapHoldPending) {
            engageTapHoldDrag();
          } else {
            clearTapHoldTimer();
            lastSingleTapAt = 0;
          }
        }
        moved = true;
        lastTap = null;
        clearTimeout(hold);
      }
      if (!moved) return;
      if (currentMode === 'trackpad') {
        const view = options.viewport();
        if (view.width > 0 && view.height > 0 && view.remoteWidth > 0 && view.remoteHeight > 0) {
          const timestamp = now();
          const dx = point.x - previous.x;
          const dy = point.y - previous.y;
          const dt = Math.max(1, timestamp - lastMoveAt);
          const instSpeed = Math.hypot(dx, dy) / dt;
          emaSpeed = emaSpeed === 0 ? instSpeed : emaSpeed * 0.65 + instSpeed * 0.35;
          const gain = trackpadGain(view.remoteWidth, emaSpeed);
          const fitted = fit(view);
          const denomX = Math.max(1, fitted.width * transform.scale);
          const denomY = Math.max(1, fitted.height * transform.scale);
          cursor = {
            x: clamp01(cursor.x + (dx * gain) / denomX),
            y: clamp01(cursor.y + (dy * gain) / denomY),
          };
          emitCursor();
          options.send({ type: 'pointer', action: 'move', x: cursor.x, y: cursor.y });
          autoFollowCursorEdge(view);
          lastMoveAt = timestamp;
        }
      } else if (currentMode === 'drag') {
        transform = { ...transform, x: transform.x + point.x - previous.x, y: transform.y + point.y - previous.y };
        options.apply(transform);
      } else {
        const remote = desktopPoint(point, options.viewport(), transform);
        if (remote) {
          const initial = desktopPoint(start, options.viewport(), transform);
          if (!dragging && initial) { options.onHaptic?.('press'); options.send({ type: 'pointer', action: 'down', ...initial }); dragging = true; }
          if (dragging) options.send({ type: 'pointer', action: 'move', ...remote });
        }
      }
      previous = point;
    },
    moveMany(points: ReadonlyMap<number, Point>) {
      let last: [number, Point] | undefined;
      for (const [id, point] of points) {
        if (!pointers.has(id)) continue;
        pointers.set(id, point);
        last = [id, point];
      }
      if (last) gestures.move(...last);
    },
    up(id: number, point: Point, cancelled = false) {
      if (!pointers.has(id)) return;
      clearTimeout(hold);
      clearTapHoldTimer();
      pointers.delete(id);
      const currentMode = options.mode();
      const timestamp = now();
      if (twoFinger && cancelled) twoFinger.cancelled = true;
      if (currentMode === 'trackpad') {
        if (tapHoldDrag) {
          if (cancelled) {
            release();
          } else {
            dragging = false;
            tapHoldDrag = false;
            stopPulse();
            cursorPressed = false;
            emitCursor();
            options.onHaptic?.('release');
            options.send({ type: 'pointer', action: 'up', x: cursor.x, y: cursor.y });
          }
          lastSingleTapAt = 0;
        } else if (!cancelled && !multi && !moved && timestamp - downAt < TAP_MAX_MS) {
          options.onHaptic?.('click');
          options.send({ type: 'pointer', action: 'click', x: cursor.x, y: cursor.y });
          triggerClickPulse();
          if (tapHoldPending) {
            tapHoldPending = false;
            lastSingleTapAt = 0;
          } else {
            lastSingleTapAt = timestamp;
          }
        } else {
          tapHoldPending = false;
        }
      } else if (currentMode === 'cursor' && !cancelled && !multi && !moved && !contextClicked) {
        const remote = desktopPoint(point, options.viewport(), transform);
        if (remote) {
          options.onHaptic?.('click');
          options.send({ type: 'pointer', action: 'click', ...remote });
        }
      }
      if (currentMode === 'drag' && !cancelled && !multi && !moved && timestamp - downAt < TAP_MAX_MS) {
        const tap = { x: point.x, y: point.y, time: timestamp };
        if (isDoubleTap(lastTap, tap)) {
          if (transform.scale > 1) transform = { ...INITIAL_DESKTOP_TRANSFORM };
          else {
            const scale = 2.5, ratio = scale / transform.scale;
            transform = clampDesktopTransform({ scale, x: point.x - (point.x - transform.x) * ratio,
              y: point.y - (point.y - transform.y) * ratio }, options.viewport());
          }
          options.apply(transform, true); lastTap = null;
        } else lastTap = tap;
      } else if (currentMode !== 'trackpad') {
        lastTap = null;
      }
      if (currentMode !== 'trackpad') {
        if (dragging && !cancelled) options.onHaptic?.('release');
        release();
      }
      if (!pointers.size) {
        const completedTwoFinger = twoFinger;
        twoFinger = null;
        pinch = null;
        start = previous = null;
        multi = false;
        if (completedTwoFinger) {
          if (!completedTwoFinger.cancelled && completedTwoFinger.intent === 'undecided' && completedTwoFinger.maxMove < TWO_FINGER_DISAMBIGUATION_PX && timestamp - completedTwoFinger.downAt < TAP_MAX_MS) {
            options.onHaptic?.('click');
            options.send({ type: 'pointer', action: 'right', x: cursor.x, y: cursor.y });
          } else if (!completedTwoFinger.cancelled && completedTwoFinger.intent === 'scroll') {
            if (Math.hypot(completedTwoFinger.vx, completedTwoFinger.vy) > INERTIA_MIN_SPEED_PX_PER_MS) {
              startScrollInertia(completedTwoFinger.vx, completedTwoFinger.vy);
            }
          } else if (completedTwoFinger.intent === 'pinch') {
            if (transform.scale <= 1) {
              snapToFit();
            } else {
              const view = options.viewport();
              transform = clampDesktopTransform(transform, view);
              options.apply(transform, true);
              clampCursorIntoViewport(view);
            }
          }
        } else if (transform.scale <= 1) {
          snapToFit();
        }
      }
    },
    cancel,
    refit() {
      if (transform.scale <= 1) { snapToFit(); return; }
      const view = options.viewport();
      transform = clampDesktopTransform(transform, view);
      options.apply(transform);
      if (options.mode() === 'trackpad') clampCursorIntoViewport(view);
    },
    reset() {
      cancel();
      transform = { ...INITIAL_DESKTOP_TRANSFORM }; options.apply(transform);
    },
  };
  return gestures;
}
