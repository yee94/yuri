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

export type NativeImagePreviewFrame = {
  /** The contained image size. */
  size: NativeImagePreviewSize;
  /** The contained image's frame inside the viewport (page coordinates). */
  rect: NativeImagePreviewRect;
};

export const NATIVE_IMAGE_PREVIEW_OPEN_DURATION_MS = 260;
export const NATIVE_IMAGE_PREVIEW_RETURN_DURATION_MS = 240;
export const NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS = 160;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

const positive = (size: NativeImagePreviewSize | null | undefined): NativeImagePreviewSize | null => (
  size && Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0
    ? { width: size.width, height: size.height }
    : null
);

/** `object-fit: contain`, at least one point, as the Web `getFittedImageSize` does. */
export const nativeImagePreviewFitSize = (
  natural: NativeImagePreviewSize | null | undefined,
  viewport: NativeImagePreviewSize | null | undefined,
): NativeImagePreviewSize => {
  const source = positive(natural);
  const area = positive(viewport);
  if (!source || !area) return { width: 1, height: 1 };
  const scale = Math.min(area.width / source.width, area.height / source.height);
  return {
    width: Math.max(1, source.width * scale),
    height: Math.max(1, source.height * scale),
  };
};

/** The contained size centered in the viewport. */
export const nativeImagePreviewFitFrame = (
  natural: NativeImagePreviewSize | null | undefined,
  viewport: NativeImagePreviewSize | null | undefined,
): NativeImagePreviewFrame => {
  const area = positive(viewport) ?? { width: 1, height: 1 };
  const size = nativeImagePreviewFitSize(natural, area);
  return {
    size,
    rect: {
      x: (area.width - size.width) / 2,
      y: (area.height - size.height) / 2,
      width: size.width,
      height: size.height,
    },
  };
};

/**
 * Where the full-size image starts when the viewer opens: scaled and moved so its displayed
 * area covers the thumbnail's page frame (`object-fit: cover`, as the card crops). `null` when
 * a frame is unusable, which makes the viewer fall back to a fade.
 */
export const nativeImagePreviewTransition = (
  natural: NativeImagePreviewSize | null | undefined,
  viewport: NativeImagePreviewSize | null | undefined,
  source: NativeImagePreviewRect | null | undefined,
): NativeImagePreviewTransition | null => {
  if (!source || !Number.isFinite(source.x) || !Number.isFinite(source.y)
    || !Number.isFinite(source.width) || !Number.isFinite(source.height)
    || source.width <= 0 || source.height <= 0) return null;
  const full = nativeImagePreviewFitFrame(natural, viewport).rect;
  if (full.width <= 0 || full.height <= 0) return null;
  const scale = Math.max(source.width / full.width, source.height / full.height);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  return {
    scale,
    x: source.x + source.width / 2 - (full.x + full.width / 2),
    y: source.y + source.height / 2 - (full.y + full.height / 2),
    cropX: clamp(source.width / (full.width * scale), 0.01, 1),
    cropY: clamp(source.height / (full.height * scale), 0.01, 1),
  };
};

/** Clamps a caller index into `0..length-1` (`0` for an empty gallery). */
export const nativeImagePreviewClampIndex = (index: number, length: number): number => {
  if (!Number.isFinite(length) || length <= 0) return 0;
  const last = Math.floor(length) - 1;
  if (!Number.isFinite(index)) return 0;
  return clamp(Math.round(index), 0, last);
};

/** Only an animated return is worth waiting for when a live source frame exists and motion is allowed. */
export const nativeImagePreviewCloseAnimation = (
  source: NativeImagePreviewTransition | null,
  reducedMotion: boolean,
): 'source' | 'fade' => (source && !reducedMotion ? 'source' : 'fade');

/**
 * The bitmap area actually visible in the thumbnail frame, in page coordinates.
 *
 * A message frame contains the image (letterboxing), so the return must land on the letterboxed
 * picture, not the whole 160pt box, or the image would squash on the way back. A compact frame
 * crops with `cover`, so its visible extent is the frame itself. Unknown source dimensions
 * return `null`, which the viewer renders as a fade instead of guessing a warp.
 */
export const nativeImagePreviewSourceRect = (
  rect: NativeImagePreviewRect | null | undefined,
  natural: NativeImagePreviewSize | null | undefined,
  mode: 'contain' | 'cover',
  position: 'left' | 'center' = 'center',
): NativeImagePreviewRect | null => {
  if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)
    || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)
    || rect.width <= 0 || rect.height <= 0) return null;
  const source = positive(natural);
  if (!source) return null;
  if (mode === 'cover') return { ...rect };
  const scale = Math.min(rect.width / source.width, rect.height / source.height);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const width = Math.max(1, source.width * scale);
  const height = Math.max(1, source.height * scale);
  return {
    x: position === 'left' ? rect.x : rect.x + (rect.width - width) / 2,
    y: rect.y + (rect.height - height) / 2,
    width,
    height,
  };
};
