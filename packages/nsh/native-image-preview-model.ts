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
