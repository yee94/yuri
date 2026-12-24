import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  clampDesktopTransform,
  createDesktopGestures,
  desktopPoint,
  projectDesktopCursor,
  trackpadGain,
  type DesktopCursorState,
  type DesktopGestureInput,
  type DesktopHapticKind,
  type DesktopInteractionMode,
  type DesktopTransform,
  type DesktopViewport,
} from './gestures';

const VIEW: DesktopViewport = { width: 400, height: 800, remoteWidth: 1600, remoteHeight: 900 };

function harness(mode: DesktopInteractionMode = 'trackpad', view: DesktopViewport = VIEW) {
  let currentMode: DesktopInteractionMode = mode;
  let currentView = view;
  let clock = 1000;
  const sent: DesktopGestureInput[] = [];
  const transforms: Array<{ transform: DesktopTransform; settle?: boolean }> = [];
  const cursors: DesktopCursorState[] = [];
  const haptics: DesktopHapticKind[] = [];
  const gestures = createDesktopGestures({
    viewport: () => currentView,
    mode: () => currentMode,
    send: input => sent.push(input),
    apply: (transform, settle) => transforms.push({ transform: { ...transform }, settle }),
    onCursorChange: cursor => cursors.push({ ...cursor }),
    onHaptic: kind => haptics.push(kind),
    now: () => clock,
  });
  return {
    gestures,
    sent,
    transforms,
    cursors,
    haptics,
    advance(ms: number) {
      clock += ms;
    },
    setMode(next: DesktopInteractionMode) {
      currentMode = next;
    },
    setView(next: DesktopViewport) {
      currentView = next;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('trackpadGain acceleration curve', () => {
  test('gives fine precision at slow speed and smooth acceleration on fast flicks', () => {
    const slow = trackpadGain(1920, 0.05);
    const medium = trackpadGain(1920, 0.6);
    const fast = trackpadGain(1920, 2.0);
    expect(slow).toBeGreaterThan(0.8);
    expect(medium).toBeGreaterThan(slow);
    expect(fast).toBeGreaterThan(medium * 1.4);
    expect(trackpadGain(2560, 0.5)).toBeGreaterThan(trackpadGain(1280, 0.5));
  });
});

describe('coordinate projection helpers', () => {
  test('projectDesktopCursor is the exact inverse of desktopPoint', () => {
    const transform = clampDesktopTransform({ scale: 2.5, x: -120, y: -240 }, VIEW);
    const projected = projectDesktopCursor({ x: 0.35, y: 0.65 }, VIEW, transform);
    expect(projected).not.toBeNull();
    const roundTrip = desktopPoint(projected!, VIEW, transform);
    expect(roundTrip).not.toBeNull();
    expect(roundTrip!.x).toBeCloseTo(0.35, 5);
    expect(roundTrip!.y).toBeCloseTo(0.65, 5);
  });
});

describe('trackpad mode (Screens-style gestures)', () => {
  test('single-finger slide moves virtual cursor relatively with acceleration and updates local cursor immediately', () => {
    const h = harness('trackpad');
    expect(h.gestures.cursor()).toEqual({ x: 0.5, y: 0.5, pressed: false });

    // Slow movement
    h.gestures.down(1, { x: 100, y: 300 });
    h.advance(100);
    h.gestures.move(1, { x: 112, y: 300 });
    const afterSlow = h.gestures.cursor().x;
    expect(afterSlow).toBeGreaterThan(0.5);
    expect(h.cursors.at(-1)?.x).toBe(afterSlow);
    expect(h.sent.at(-1)).toEqual({ type: 'pointer', action: 'move', x: afterSlow, y: 0.5 });

    // Fast flick over same distance moves cursor significantly farther
    h.gestures.up(1, { x: 112, y: 300 });
    h.gestures.setCursor({ x: 0.5, y: 0.5 });
    h.gestures.down(2, { x: 100, y: 300 });
    h.advance(4);
    h.gestures.move(2, { x: 112, y: 300 });
    const afterFast = h.gestures.cursor().x;
    expect(afterFast - 0.5).toBeGreaterThan((afterSlow - 0.5) * 1.5);
    h.gestures.up(2, { x: 112, y: 300 });
  });

  test('single-finger tap emits left click at virtual cursor with brief press pulse', () => {
    vi.useFakeTimers();
    const h = harness('trackpad');
    h.gestures.setCursor({ x: 0.25, y: 0.75 });
    h.gestures.down(1, { x: 200, y: 400 });
    h.advance(40);
    h.gestures.up(1, { x: 201, y: 400 });

    expect(h.sent).toEqual([{ type: 'pointer', action: 'click', x: 0.25, y: 0.75 }]);
    expect(h.gestures.cursor().pressed).toBe(true);
    vi.advanceTimersByTime(100);
    expect(h.gestures.cursor().pressed).toBe(false);
  });

  test('tap-and-a-half drag within 260ms sends pointer down, drags relatively, and sends pointer up on lift', () => {
    vi.useFakeTimers();
    const h = harness('trackpad');
    h.gestures.setCursor({ x: 0.4, y: 0.4 });

    // First tap
    h.gestures.down(1, { x: 200, y: 400 });
    h.advance(40);
    h.gestures.up(1, { x: 200, y: 400 });
    expect(h.sent).toEqual([{ type: 'pointer', action: 'click', x: 0.4, y: 0.4 }]);

    // Second touch down within 260ms, then drag
    h.advance(120);
    h.gestures.down(2, { x: 200, y: 400 });
    h.advance(20);
    h.gestures.move(2, { x: 230, y: 410 });
    expect(h.gestures.cursor().pressed).toBe(true);
    expect(h.sent[1]).toEqual({ type: 'pointer', action: 'down', x: 0.4, y: 0.4 });
    expect(h.sent[2]?.type).toBe('pointer');
    expect((h.sent[2] as { action: string }).action).toBe('move');

    const dragged = h.gestures.cursor();
    expect(dragged.x).toBeGreaterThan(0.4);
    expect(dragged.y).toBeGreaterThan(0.4);

    h.gestures.up(2, { x: 230, y: 410 });
    expect(h.gestures.cursor().pressed).toBe(false);
    expect(h.sent.at(-1)).toEqual({ type: 'pointer', action: 'up', x: dragged.x, y: dragged.y });
  });

  test('single-finger tap with slight thumb wobble (<=10px) still emits click and tap-hold-in-place engages drag', () => {
    vi.useFakeTimers();
    const h = harness('trackpad');
    h.gestures.setCursor({ x: 0.3, y: 0.6 });

    // Single tap with 8px finger roll still registers as a left click
    h.gestures.down(1, { x: 180, y: 360 });
    h.advance(30);
    h.gestures.move(1, { x: 188, y: 360 });
    h.advance(30);
    h.gestures.up(1, { x: 188, y: 360 });
    expect(h.sent).toEqual([{ type: 'pointer', action: 'click', x: 0.3, y: 0.6 }]);

    // Second touch down at 320ms and held for 200ms engages drag even before sliding
    h.advance(320);
    h.gestures.down(2, { x: 188, y: 360 });
    vi.advanceTimersByTime(210);
    expect(h.gestures.cursor().pressed).toBe(true);
    expect(h.sent[1]).toEqual({ type: 'pointer', action: 'down', x: 0.3, y: 0.6 });

    h.advance(220);
    h.gestures.move(2, { x: 220, y: 380 });
    expect(h.sent[2]?.type).toBe('pointer');
    expect((h.sent[2] as { action: string }).action).toBe('move');

    h.gestures.up(2, { x: 220, y: 380 });
    expect(h.gestures.cursor().pressed).toBe(false);
    expect(h.sent.at(-1)?.type).toBe('pointer');
    expect((h.sent.at(-1) as { action: string }).action).toBe('up');
  });

  test('two-finger tap emits right click at virtual cursor', () => {
    const h = harness('trackpad');
    h.gestures.setCursor({ x: 0.6, y: 0.3 });
    h.gestures.down(1, { x: 150, y: 300 });
    h.gestures.down(2, { x: 250, y: 300 });
    h.advance(60);
    h.gestures.up(1, { x: 151, y: 301 });
    h.gestures.up(2, { x: 251, y: 300 });

    expect(h.sent).toEqual([{ type: 'pointer', action: 'right', x: 0.6, y: 0.3 }]);
  });

  test('two-finger parallel slide sends remote scroll with inertia on flick release', () => {
    vi.useFakeTimers();
    const h = harness('trackpad');
    h.gestures.setCursor({ x: 0.5, y: 0.5 });

    h.gestures.down(1, { x: 150, y: 400 });
    h.gestures.down(2, { x: 250, y: 400 });
    h.advance(16);
    h.gestures.moveMany(new Map([[1, { x: 150, y: 370 }], [2, { x: 250, y: 370 }]]));
    h.advance(16);
    h.gestures.moveMany(new Map([[1, { x: 150, y: 330 }], [2, { x: 250, y: 330 }]]));

    expect(h.transforms).toHaveLength(0);
    expect(h.sent.length).toBeGreaterThanOrEqual(1);
    expect(h.sent[0]).toMatchObject({ type: 'scroll', x: 0.5, y: 0.5 });
    expect((h.sent[0] as { dy: number }).dy).toBeLessThan(0);

    const beforeRelease = h.sent.length;
    h.gestures.up(1, { x: 150, y: 330 });
    h.gestures.up(2, { x: 250, y: 330 });

    vi.advanceTimersByTime(64);
    expect(h.sent.length).toBeGreaterThan(beforeRelease);
    h.gestures.cancel();
  });

  test('two-finger pinch zooms locally and clamps cursor into visible viewport on end', () => {
    const h = harness('trackpad');
    h.gestures.setCursor({ x: 0.98, y: 0.98 });

    h.gestures.down(1, { x: 150, y: 350 });
    h.gestures.down(2, { x: 250, y: 350 });
    h.advance(16);
    // Spread fingers apart horizontally around left-center area
    h.gestures.moveMany(new Map([[1, { x: 100, y: 350 }], [2, { x: 300, y: 350 }]]));
    h.advance(16);
    h.gestures.moveMany(new Map([[1, { x: 50, y: 350 }], [2, { x: 350, y: 350 }]]));

    expect(h.transforms.length).toBeGreaterThan(0);
    expect(h.transforms.at(-1)!.transform.scale).toBeGreaterThan(1.2);
    expect(h.sent.some(item => item.type === 'scroll')).toBe(false);

    h.gestures.up(1, { x: 50, y: 350 });
    h.gestures.up(2, { x: 350, y: 350 });

    const finalTransform = h.transforms.at(-1)!.transform;
    const screenPos = projectDesktopCursor(h.gestures.cursor(), VIEW, finalTransform)!;
    expect(screenPos.x).toBeGreaterThanOrEqual(-0.5);
    expect(screenPos.x).toBeLessThanOrEqual(VIEW.width + 0.5);
    expect(screenPos.y).toBeGreaterThanOrEqual(-0.5);
    expect(screenPos.y).toBeLessThanOrEqual(VIEW.height + 0.5);
  });

  test('zoomed edge auto-follow pans viewport when cursor approaches viewport edge', () => {
    const h = harness('trackpad');
    // Pinch zoom to ~2.5x centered at viewport middle
    h.gestures.down(1, { x: 170, y: 400 });
    h.gestures.down(2, { x: 230, y: 400 });
    h.advance(16);
    h.gestures.moveMany(new Map([[1, { x: 140, y: 400 }], [2, { x: 260, y: 400 }]]));
    h.advance(16);
    h.gestures.moveMany(new Map([[1, { x: 100, y: 400 }], [2, { x: 300, y: 400 }]]));
    h.gestures.up(1, { x: 100, y: 400 });
    h.gestures.up(2, { x: 300, y: 400 });

    const zoomed = h.transforms.at(-1)!.transform;
    expect(zoomed.scale).toBeGreaterThan(1.5);
    const xBefore = zoomed.x;

    // Slide cursor sharply right to approach viewport right edge
    h.gestures.down(3, { x: 100, y: 400 });
    h.advance(8);
    h.gestures.move(3, { x: 240, y: 400 });
    h.advance(8);
    h.gestures.move(3, { x: 380, y: 400 });
    h.gestures.up(3, { x: 380, y: 400 });

    expect(h.transforms.at(-1)!.transform.x).toBeLessThan(xBefore);
  });
});

describe('legacy drag and cursor modes remain intact', () => {
  test('drag mode pans canvas and double-tap zooms and resets', () => {
    const h = harness('drag');
    h.gestures.down(1, { x: 100, y: 400 });
    h.gestures.move(1, { x: 130, y: 420 });
    expect(h.transforms.at(-1)?.transform).toEqual({ scale: 1, x: 30, y: 20 });
    h.gestures.up(1, { x: 130, y: 420 });
    // Snap back at scale <= 1
    expect(h.transforms.at(-1)?.transform).toEqual({ scale: 1, x: 0, y: 0 });
    expect(h.sent).toHaveLength(0);

    // Double-tap zooms to 2.5x
    h.gestures.down(2, { x: 200, y: 400 });
    h.advance(40);
    h.gestures.up(2, { x: 200, y: 400 });
    h.advance(100);
    h.gestures.down(3, { x: 200, y: 400 });
    h.advance(40);
    h.gestures.up(3, { x: 200, y: 400 });
    expect(h.transforms.at(-1)?.transform.scale).toBe(2.5);
  });

  test('cursor mode clicks directly, drags remotely, and long-presses for right click', () => {
    vi.useFakeTimers();
    const h = harness('cursor');
    // Direct tap inside fitted screen (400x225 centered vertically at y=287.5..512.5)
    h.gestures.down(1, { x: 200, y: 400 });
    h.gestures.up(1, { x: 200, y: 400 });
    expect(h.sent[0]).toEqual({ type: 'pointer', action: 'click', x: 0.5, y: 0.5 });

    // Letterbox tap outside screen emits nothing
    h.gestures.down(2, { x: 200, y: 20 });
    h.gestures.up(2, { x: 200, y: 20 });
    expect(h.sent).toHaveLength(1);

    // Long press sends right click
    h.gestures.down(3, { x: 200, y: 400 });
    vi.advanceTimersByTime(600);
    expect(h.sent.at(-1)).toEqual({ type: 'pointer', action: 'right', x: 0.5, y: 0.5 });
    h.gestures.up(3, { x: 200, y: 400 });
    expect(h.haptics).toEqual(['click', 'click']);
  });

  test('emits trackpad click, press, and release haptics for tap, double-tap drag, and right click', () => {
    vi.useFakeTimers();
    const h = harness('trackpad');

    // Single tap -> click haptic
    h.gestures.down(1, { x: 200, y: 400 });
    h.advance(30);
    h.gestures.up(1, { x: 202, y: 401 });
    expect(h.haptics).toEqual(['click']);

    // Second tap + hold -> press haptic on down, release haptic on lift
    h.advance(140);
    h.gestures.down(2, { x: 202, y: 401 });
    vi.advanceTimersByTime(210);
    expect(h.haptics).toEqual(['click', 'press']);
    h.gestures.up(2, { x: 202, y: 401 });
    expect(h.haptics).toEqual(['click', 'press', 'release']);

    // Two-finger tap -> click haptic on right click
    h.advance(400);
    h.gestures.down(3, { x: 160, y: 300 });
    h.gestures.down(4, { x: 240, y: 300 });
    h.advance(50);
    h.gestures.up(3, { x: 160, y: 300 });
    h.gestures.up(4, { x: 240, y: 300 });
    expect(h.haptics).toEqual(['click', 'press', 'release', 'click']);
  });
});
