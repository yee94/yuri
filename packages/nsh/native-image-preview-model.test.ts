import { expect, test } from 'vitest';
import {
  createNativeImagePreviewWheelState,
  nativeImagePreviewClampIndex,
  nativeImagePreviewCloseAnimation,
  nativeImagePreviewFitFrame,
  nativeImagePreviewFitSize,
  nativeImagePreviewFormatTime,
  nativeImagePreviewPointInFrame,
  nativeImagePreviewSourceRect,
  nativeImagePreviewTransition,
  nativeImagePreviewWheelAction,
  nativeImagePreviewZoomStep,
} from './native-image-preview-model';

const viewport = { width: 390, height: 844 };

test('the contained fit stays inside the viewport and centers like object-fit: contain', () => {
  const size = nativeImagePreviewFitSize({ width: 400, height: 300 }, viewport);
  expect(size).toEqual({ width: 390, height: 292.5 });
  const frame = nativeImagePreviewFitFrame({ width: 400, height: 300 }, viewport);
  expect(frame.rect.x).toBe(0);
  expect(frame.rect.y).toBeCloseTo((844 - 292.5) / 2);
  expect(frame.rect.width).toBe(390);

  // A tall image is limited by height instead.
  expect(nativeImagePreviewFitSize({ width: 300, height: 1200 }, viewport)).toEqual({ width: 211, height: 844 });

  // Unknown sizes never divide by zero.
  expect(nativeImagePreviewFitSize(null, viewport)).toEqual({ width: 1, height: 1 });
  expect(nativeImagePreviewFitSize({ width: 400, height: 300 }, { width: 0, height: 0 })).toEqual({ width: 1, height: 1 });
});

test('the source transition covers the thumbnail frame and maps back to the full frame', () => {
  const from = nativeImagePreviewTransition(
    { width: 400, height: 300 },
    viewport,
    { x: 100, y: 200, width: 200, height: 150 },
  );
  expect(from).not.toBeNull();
  // The thumbnail is 200x150 in a 390x292.5 frame: a uniform 0.5128 cover scale.
  expect(from!.scale).toBeCloseTo(200 / 390);
  expect(from!.x).toBeCloseTo(100 + 100 - 195);
  expect(from!.y).toBeCloseTo(200 + 75 - (275.75 + 146.25));
  // Same aspect: nothing to crop.
  expect(from!.cropX).toBeCloseTo(1);
  expect(from!.cropY).toBeCloseTo(1);

  // A square cover thumbnail of a 3:2 picture crops the sides to land on the exact square.
  const square = nativeImagePreviewTransition({ width: 120, height: 80 }, viewport, { x: 76, y: 373, width: 96, height: 96 });
  expect(square!.scale).toBeCloseTo(96 / 260);
  expect(390 * square!.scale * square!.cropX).toBeCloseTo(96);
  expect(260 * square!.scale * square!.cropY).toBeCloseTo(96);
  expect(square!.cropY).toBeCloseTo(1);

  // No measurable source (unmounted, recycled) means the viewer fades instead.
  expect(nativeImagePreviewTransition({ width: 400, height: 300 }, viewport, null)).toBeNull();
  expect(nativeImagePreviewTransition({ width: 400, height: 300 }, viewport, { x: 0, y: 0, width: 0, height: 0 })).toBeNull();
  expect(nativeImagePreviewTransition({ width: 400, height: 300 }, viewport, { x: Number.NaN, y: 0, width: 10, height: 10 })).toBeNull();
});

test('the requested gallery index never leaves the real items', () => {
  expect(nativeImagePreviewClampIndex(5, 3)).toBe(2);
  expect(nativeImagePreviewClampIndex(-1, 3)).toBe(0);
  expect(nativeImagePreviewClampIndex(1.6, 3)).toBe(2);
  expect(nativeImagePreviewClampIndex(2, 0)).toBe(0);
  expect(nativeImagePreviewClampIndex(Number.NaN, 3)).toBe(0);
});

test('only a live source frame with motion allowed animates the return', () => {
  const from = nativeImagePreviewTransition({ width: 400, height: 300 }, viewport, { x: 20, y: 120, width: 200, height: 150 });
  expect(nativeImagePreviewCloseAnimation(from, false)).toBe('source');
  expect(nativeImagePreviewCloseAnimation(from, true)).toBe('fade');
  expect(nativeImagePreviewCloseAnimation(null, false)).toBe('fade');
});

test('the source rect is the letterboxed picture in a contain frame and the cropped frame when compact', () => {
  const frame = { x: 10, y: 20, width: 240, height: 160 };
  // 400x300 into a 240x160 box: height-limited, so the picture is centered with side bars.
  const contain = nativeImagePreviewSourceRect(frame, { width: 400, height: 300 }, 'contain');
  expect(nativeImagePreviewSourceRect(frame, { width: 400, height: 300 }, 'contain', 'left')?.x).toBe(frame.x);
  expect(contain).not.toBeNull();
  expect(contain!.height).toBeCloseTo(160);
  expect(contain!.width).toBeCloseTo(160 / 300 * 400);
  expect(contain!.x).toBeCloseTo(10 + (240 - (160 / 300 * 400)) / 2);
  expect(contain!.y).toBeCloseTo(20);

  // A compact frame crops (cover): its visible extent is the frame itself.
  expect(nativeImagePreviewSourceRect(frame, { width: 400, height: 300 }, 'cover')).toEqual(frame);

  // Unknown or unusable dimensions fall back to the viewer's fade.
  expect(nativeImagePreviewSourceRect(frame, null, 'contain')).toBeNull();
  expect(nativeImagePreviewSourceRect({ x: 0, y: 0, width: 0, height: 10 }, { width: 40, height: 30 }, 'contain')).toBeNull();
  expect(nativeImagePreviewSourceRect(frame, { width: 0, height: 0 }, 'cover')).toBeNull();
});

test('zoom step scales smoothly, clamps to bounds, and snaps back to 100%', () => {
  const up1 = nativeImagePreviewZoomStep(1, 'in');
  expect(up1).toBeCloseTo(1.4, 2);
  expect(nativeImagePreviewZoomStep(up1, 'out')).toBe(1);
  expect(nativeImagePreviewZoomStep(4.5, 'in', 1, 5)).toBe(5);
  expect(nativeImagePreviewZoomStep(1, 'out', 1, 5)).toBe(1);
});

test('wheel action supports desktop horizontal trackpad paging with momentum latch, mouse notches, pan, and Ctrl+wheel zoom', () => {
  const st = createNativeImagePreviewWheelState();

  // Ctrl + wheel zooms an image, but not a video.
  const zoomIn = nativeImagePreviewWheelAction(
    { dx: 0, dy: -40, deltaMode: 'points', ctrlKey: true, now: 100, scale: 1, hasGallery: true },
    st,
  );
  expect(zoomIn.kind).toBe('zoom');
  if (zoomIn.kind === 'zoom') expect(zoomIn.factor).toBeGreaterThan(1);

  expect(
    nativeImagePreviewWheelAction(
      { dx: 0, dy: -40, deltaMode: 'points', ctrlKey: true, now: 110, scale: 1, hasGallery: true, isVideo: true },
      st,
    ),
  ).toEqual({ kind: 'none' });

  // Zoomed image pans instead of switching slides.
  expect(
    nativeImagePreviewWheelAction(
      { dx: 24, dy: -12, deltaMode: 'points', now: 120, scale: 2, hasGallery: true },
      st,
    ),
  ).toEqual({ kind: 'pan', dx: -24, dy: 12 });

  // Horizontal trackpad points accumulate past 48pt threshold, step once, then latch against momentum.
  expect(
    nativeImagePreviewWheelAction(
      { dx: 30, dy: 2, deltaMode: 'points', now: 500, scale: 1, hasGallery: true },
      st,
    ),
  ).toEqual({ kind: 'none' });
  expect(
    nativeImagePreviewWheelAction(
      { dx: 24, dy: 0, deltaMode: 'points', now: 520, scale: 1, hasGallery: true },
      st,
    ),
  ).toEqual({ kind: 'step', direction: 1 });
  // Momentum events within cooldown window do not double-skip.
  expect(
    nativeImagePreviewWheelAction(
      { dx: 60, dy: 0, deltaMode: 'points', now: 600, scale: 1, hasGallery: true },
      st,
    ),
  ).toEqual({ kind: 'none' });

  // After cooldown, mouse wheel notches step cleanly even on a video slide.
  expect(
    nativeImagePreviewWheelAction(
      { dx: 0, dy: -1, deltaMode: 'lines', now: 1000, scale: 1, hasGallery: true, isVideo: true },
      st,
    ),
  ).toEqual({ kind: 'step', direction: -1 });
});

test('formats video durations cleanly across seconds, minutes, and hours', () => {
  expect(nativeImagePreviewFormatTime(0)).toBe('0:00');
  expect(nativeImagePreviewFormatTime(-5)).toBe('0:00');
  expect(nativeImagePreviewFormatTime(Number.NaN)).toBe('0:00');
  expect(nativeImagePreviewFormatTime(9.8)).toBe('0:09');
  expect(nativeImagePreviewFormatTime(75)).toBe('1:15');
  expect(nativeImagePreviewFormatTime(3665)).toBe('1:01:05');
});

test('hit-tests whether a click falls inside or outside the centered/zoomed media frame', () => {
  const vp = { width: 1200, height: 800 };
  const frame = { width: 600, height: 400 };
  // Centered frame spans x: 300..900, y: 200..600.
  expect(nativeImagePreviewPointInFrame({ x: 600, y: 400 }, frame, vp, { x: 0, y: 0, scale: 1 })).toBe(true);
  expect(nativeImagePreviewPointInFrame({ x: 300, y: 200 }, frame, vp, { x: 0, y: 0, scale: 1 })).toBe(true);
  expect(nativeImagePreviewPointInFrame({ x: 120, y: 400 }, frame, vp, { x: 0, y: 0, scale: 1 })).toBe(false);
  expect(nativeImagePreviewPointInFrame({ x: 600, y: 80 }, frame, vp, { x: 0, y: 0, scale: 1 })).toBe(false);
  // Zoomed 2x + panned +100px right spans x: 100..1300, y: 0..800.
  expect(nativeImagePreviewPointInFrame({ x: 120, y: 400 }, frame, vp, { x: 100, y: 0, scale: 2 })).toBe(true);
  expect(nativeImagePreviewPointInFrame({ x: 40, y: 400 }, frame, vp, { x: 100, y: 0, scale: 2 })).toBe(false);
});
