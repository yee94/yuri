/**
 * Pure geometry for the NSH image preview.
 *
 * NSH and Web share pointer geometry in `imageViewerTransform.ts`. This module owns the
 * native thumbnail and source-transition geometry. Keep it free of native imports.
 */
export type NativeImagePreviewSize = { width: number; height: number };
export type NativeImagePreviewRect = { x: number; y: number; width: number; height: number };
/**
 * Maps the full-size frame onto the thumbnail frame: translate from the full frame, then scale.
 * `cropX` / `cropY` are the clip frame's share of the scaled picture on each axis (1 = whole
 * axis visible): a square thumbnail of a wide picture keeps `cropY` 1 and crops X.
 */
export type NativeImagePreviewTransition = { scale: number; x: number; y: number; cropX: number; cropY: number };
/** The contained image size and its frame inside the viewport (page coordinates). */
export type NativeImagePreviewFrame = { size: NativeImagePreviewSize; rect: NativeImagePreviewRect };

export const NATIVE_IMAGE_PREVIEW_OPEN_DURATION_MS = 260;
export const NATIVE_IMAGE_PREVIEW_RETURN_DURATION_MS = 240;
export const NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS = 160;
export const NATIVE_IMAGE_PREVIEW_ZOOM_STEP = 1.4;
export const NATIVE_IMAGE_PREVIEW_WHEEL_STEP_POINTS = 48;
export const NATIVE_IMAGE_PREVIEW_WHEEL_COOLDOWN_MS = 280;

export type NativeImagePreviewWheelInput = {
  dx: number;
  dy: number;
  deltaMode: 'points' | 'lines';
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  now: number;
  scale: number;
  hasGallery: boolean;
  isVideo?: boolean;
};

export type NativeImagePreviewWheelState = {
  accumX: number;
  lastEventAt: number;
  cooldownUntil: number;
};

export type NativeImagePreviewWheelAction =
  | { kind: 'none' }
  | { kind: 'zoom'; factor: number }
  | { kind: 'pan'; dx: number; dy: number }
  | { kind: 'step'; direction: -1 | 1 };

export const createNativeImagePreviewWheelState = (): NativeImagePreviewWheelState => ({
  accumX: 0,
  lastEventAt: 0,
  cooldownUntil: 0,
});

/** Computes the next stepped zoom scale for +/- controls and keyboard shortcuts. */
export function nativeImagePreviewZoomStep(
  scale: number,
  direction: 'in' | 'out',
  minScale = 1,
  maxScale = 5,
): number {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : minScale;
  const raw = direction === 'in' ? safeScale * NATIVE_IMAGE_PREVIEW_ZOOM_STEP : safeScale / NATIVE_IMAGE_PREVIEW_ZOOM_STEP;
  const clamped = clamp(raw, minScale, maxScale);
  return Math.abs(clamped - minScale) < 0.04 ? minScale : Math.round(clamped * 100) / 100;
}

/**
 * Resolves a desktop wheel / trackpad scroll event in the fullscreen media gallery.
 * - Ctrl/Meta + wheel zooms around the pointer (for images).
 * - When zoomed in (> 101%), scrolling pans the image.
 * - At resting zoom with multiple items, horizontal trackpad swipe, Shift+wheel,
 *   or mouse wheel notches step cleanly through the gallery with momentum latching.
 */
export function nativeImagePreviewWheelAction(
  input: NativeImagePreviewWheelInput,
  state: NativeImagePreviewWheelState,
): NativeImagePreviewWheelAction {
  const dx = Number.isFinite(input.dx) ? input.dx : 0;
  const dy = Number.isFinite(input.dy) ? input.dy : 0;
  if (dx === 0 && dy === 0) return { kind: 'none' };

  if ((input.ctrlKey || input.metaKey) && !input.isVideo) {
    const unit = input.deltaMode === 'lines' ? dy * 32 : dy;
    const factor = Math.exp(-clamp(unit, -160, 160) * 0.0045);
    return Number.isFinite(factor) && factor > 0 ? { kind: 'zoom', factor } : { kind: 'none' };
  }

  if (!input.isVideo && input.scale > 1.01) {
    const mult = input.deltaMode === 'lines' ? 28 : 1;
    return { kind: 'pan', dx: -dx * mult, dy: -dy * mult };
  }

  if (!input.hasGallery) return { kind: 'none' };

  // Reset accumulator after a brief pause between distinct scroll gestures.
  if (input.now - state.lastEventAt > 180) {
    state.accumX = 0;
  }
  state.lastEventAt = input.now;

  if (input.now < state.cooldownUntil) {
    return { kind: 'none' };
  }

  const horizontal = Math.abs(dx) > Math.abs(dy) * 1.15;
  const primary = horizontal
    ? dx
    : input.shiftKey || input.deltaMode === 'lines'
      ? dy
      : 0;

  if (primary === 0) return { kind: 'none' };

  if (input.deltaMode === 'lines') {
    state.accumX = 0;
    state.cooldownUntil = input.now + NATIVE_IMAGE_PREVIEW_WHEEL_COOLDOWN_MS;
    return { kind: 'step', direction: primary > 0 ? 1 : -1 };
  }

  // Flip sign cleanly if the user reverses scroll direction mid-gesture.
  if (state.accumX !== 0 && Math.sign(state.accumX) !== Math.sign(primary)) {
    state.accumX = 0;
  }
  state.accumX += primary;
  if (Math.abs(state.accumX) >= NATIVE_IMAGE_PREVIEW_WHEEL_STEP_POINTS) {
    const direction: -1 | 1 = state.accumX > 0 ? 1 : -1;
    state.accumX = 0;
    state.cooldownUntil = input.now + NATIVE_IMAGE_PREVIEW_WHEEL_COOLDOWN_MS;
    return { kind: 'step', direction };
  }
  return { kind: 'none' };
}

/** Returns true when `point` lies inside the currently transformed centered media frame. */
export function nativeImagePreviewPointInFrame(
  point: { x: number; y: number },
  frameSize: NativeImagePreviewSize,
  viewport: NativeImagePreviewSize,
  transform: { x: number; y: number; scale: number },
): boolean {
  if (
    !Number.isFinite(point.x)
    || !Number.isFinite(point.y)
    || !(frameSize.width > 0)
    || !(frameSize.height > 0)
    || !(viewport.width > 0)
    || !(viewport.height > 0)
  ) {
    return false;
  }
  const scale = Number.isFinite(transform.scale) && transform.scale > 0 ? transform.scale : 1;
  const halfW = (frameSize.width * scale) / 2;
  const halfH = (frameSize.height * scale) / 2;
  const cx = viewport.width / 2 + (Number.isFinite(transform.x) ? transform.x : 0);
  const cy = viewport.height / 2 + (Number.isFinite(transform.y) ? transform.y : 0);
  return Math.abs(point.x - cx) <= halfW && Math.abs(point.y - cy) <= halfH;
}

/** Formats playback seconds as `m:ss` or `h:mm:ss` for video transport readouts. */
export function nativeImagePreviewFormatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

type OptSize = NativeImagePreviewSize | null | undefined;
type OptRect = NativeImagePreviewRect | null | undefined;
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const positive = (s: OptSize): NativeImagePreviewSize | null => (s && Number.isFinite(s.width) && Number.isFinite(s.height) && s.width > 0 && s.height > 0 ? { width: s.width, height: s.height } : null);
const validRect = (r: OptRect): NativeImagePreviewRect | null => (r && Number.isFinite(r.x) && Number.isFinite(r.y) && positive(r) ? r : null);

/** `object-fit: contain`, at least one point, as the Web `getFittedImageSize` does. */
export function nativeImagePreviewFitSize(natural: OptSize, viewport: OptSize): NativeImagePreviewSize {
  const source = positive(natural), area = positive(viewport);
  if (!source || !area) return { width: 1, height: 1 };
  const scale = Math.min(area.width / source.width, area.height / source.height);
  return { width: Math.max(1, source.width * scale), height: Math.max(1, source.height * scale) };
}

/** The contained size centered in the viewport. */
export function nativeImagePreviewFitFrame(natural: OptSize, viewport: OptSize): NativeImagePreviewFrame {
  const area = positive(viewport) ?? { width: 1, height: 1 }, size = nativeImagePreviewFitSize(natural, area);
  return { size, rect: { x: (area.width - size.width) / 2, y: (area.height - size.height) / 2, ...size } };
}

/**
 * Where the full-size image starts when the viewer opens: scaled and moved so its displayed
 * area covers the thumbnail's page frame (`object-fit: cover`, as the card crops). `null` when
 * a frame is unusable, which makes the viewer fall back to a fade.
 */
export function nativeImagePreviewTransition(natural: OptSize, viewport: OptSize, source: OptRect): NativeImagePreviewTransition | null {
  const rect = validRect(source);
  if (!rect) return null;
  const full = nativeImagePreviewFitFrame(natural, viewport).rect, scale = full.width > 0 && full.height > 0 ? Math.max(rect.width / full.width, rect.height / full.height) : 0;
  if (!Number.isFinite(scale) || scale <= 0) return null;
  return { scale, x: rect.x + rect.width / 2 - (full.x + full.width / 2), y: rect.y + rect.height / 2 - (full.y + full.height / 2), cropX: clamp(rect.width / (full.width * scale), 0.01, 1), cropY: clamp(rect.height / (full.height * scale), 0.01, 1) };
}

/** Clamps a caller index into `0..length-1` (`0` for an empty gallery). */
export const nativeImagePreviewClampIndex = (index: number, length: number): number =>
  Number.isFinite(length) && length > 0 && Number.isFinite(index) ? clamp(Math.round(index), 0, Math.floor(length) - 1) : 0;

/** Only an animated return is worth waiting for when a live source frame exists and motion is allowed. */
export const nativeImagePreviewCloseAnimation = (source: NativeImagePreviewTransition | null, reducedMotion: boolean): 'source' | 'fade' => (source && !reducedMotion ? 'source' : 'fade');

/**
 * The bitmap area actually visible in the thumbnail frame, in page coordinates.
 *
 * A message frame contains the image (letterboxing), so the return must land on the letterboxed
 * picture, not the whole 160pt box, or the image would squash on the way back. A compact frame
 * crops with `cover`, so its visible extent is the frame itself. Unknown source dimensions
 * return `null`, which the viewer renders as a fade instead of guessing a warp.
 */
export function nativeImagePreviewSourceRect(rect: OptRect, natural: OptSize, mode: 'contain' | 'cover', position: 'left' | 'center' = 'center'): NativeImagePreviewRect | null {
  const box = validRect(rect), source = positive(natural);
  if (!box || !source) return null;
  if (mode === 'cover') return { ...box };
  const scale = Math.min(box.width / source.width, box.height / source.height);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const width = Math.max(1, source.width * scale), height = Math.max(1, source.height * scale);
  return { x: position === 'left' ? box.x : box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
}
