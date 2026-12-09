import { sendFlightDuration, sendFlightEase } from './send-flight-plan';

export type DesktopTransitionRect = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export type DesktopTransitionMeasurement = Readonly<{
  pagePosition: { x: number; y: number };
  bounds: { size: { width: number; height: number } };
}>;

export type DesktopComposerGlidePlan = Readonly<{
  startY: number;
  endY: number;
}>;

/** Shared smooth ease-in-out glide curve matching `sendFlightEase` so message flight and composer dock move in visual symmetry. */
export const DESKTOP_NEW_SESSION_TRANSITION_EASING: [number, number, number, number] = sendFlightEase;
/** Unified outgoing message send-flight duration shared across New Session, Session chat, and Assistant chat. */
export const DESKTOP_NEW_SESSION_MESSAGE_FLIGHT_DURATION_MS = sendFlightDuration;
/** Unified chat outgoing message send-flight duration (Session + Assistant + inbox delivery), identical to New Session. */
export const DESKTOP_CHAT_SEND_FLIGHT_DURATION_MS = sendFlightDuration;
export const DESKTOP_NEW_SESSION_GLIDE_DURATION_MS = sendFlightDuration;
export const DESKTOP_NEW_SESSION_CHROME_EXIT_DURATION_MS = 200;
export const DESKTOP_NEW_SESSION_STARTERS_EXIT_DURATION_MS = 180;
export const DESKTOP_NEW_SESSION_SCRIM_ENTER_DURATION_MS = 260;
export const DESKTOP_NEW_SESSION_STATUS_ENTER_DELAY_MS = 220;
export const DESKTOP_NEW_SESSION_STATUS_ENTER_DURATION_MS = 200;
export const DESKTOP_NEW_SESSION_CHAT_ENTRY_GLIDE_DURATION_MS = sendFlightDuration;
export const DESKTOP_NEW_SESSION_TRANSITION_TIMEOUT_MS = 750;

/** Exact DesktopChat bottom composer inset (`paddingBottom: 16`). */
export const DESKTOP_CHAT_COMPOSER_BOTTOM_INSET = 16;
/** Exact DesktopChat List header top clearance (`paddingTop: 64`). */
export const DESKTOP_CHAT_TRANSCRIPT_TOP_PADDING = 64;
/**
 * Exact vertical gap from the user bubble bottom to `NativeTurnHeader` in DesktopChat:
 * user actions row (24) + user row gap (28) = 52 (matches both pending footer and assistant row).
 */
export const DESKTOP_CHAT_FIRST_TURN_HEADER_GAP = 52;
/** Max wait before releasing the composer glide if send-flight takeoff hasn't fired yet. */
export const DESKTOP_NEW_SESSION_FLIGHT_SYNC_FALLBACK_MS = 80;

const COMPOSER_ORIGIN_TTL_MS = 350;
const MIN_GLIDE_DELTA_PX = 1;

function isFiniteRect(rect: DesktopTransitionRect | null | undefined): rect is DesktopTransitionRect {
  return (
    rect != null &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

export function measurementToTransitionRect(
  measurement: DesktopTransitionMeasurement | null | undefined,
): DesktopTransitionRect | null {
  if (!measurement) return null;
  const rect: DesktopTransitionRect = {
    x: measurement.pagePosition.x,
    y: measurement.pagePosition.y,
    width: measurement.bounds.size.width,
    height: measurement.bounds.size.height,
  };
  return isFiniteRect(rect) ? rect : null;
}

/**
 * FLIP vertical glide plan for the centered New Session composer moving down to
 * the exact resting bottom position of DesktopChat (`rootBottom - bottomInset`).
 *
 * Aligns the bottom edge (toolbar row) so multiline text or attachment removal
 * never introduces a 1-frame jump before takeoff.
 */
export function planNewSessionComposerGlide(params: {
  root: DesktopTransitionRect | null | undefined;
  before: DesktopTransitionRect | null | undefined;
  after?: DesktopTransitionRect | null | undefined;
  bottomInset?: number;
}): DesktopComposerGlidePlan | null {
  const { root, before } = params;
  if (!isFiniteRect(root) || !isFiniteRect(before)) return null;
  const after = isFiniteRect(params.after) ? params.after : before;
  const inset = params.bottomInset ?? DESKTOP_CHAT_COMPOSER_BOTTOM_INSET;
  const beforeBottom = before.y + before.height;
  const afterBottom = after.y + after.height;
  const targetBottom = root.y + root.height - inset;
  const startY = beforeBottom - afterBottom;
  const endY = Math.max(0, targetBottom - afterBottom);
  if (!Number.isFinite(startY) || !Number.isFinite(endY)) return null;
  if (Math.abs(endY - startY) < MIN_GLIDE_DELTA_PX) return null;
  return { startY, endY };
}

/**
 * Computes the negative `translateY` starting offset for DesktopChat's bottom
 * composer when switching directly from New Session into an existing session.
 */
export function planChatComposerEntryGlide(params: {
  origin: DesktopTransitionRect | null | undefined;
  target: DesktopTransitionRect | null | undefined;
  viewportHeight: number;
}): number {
  const { origin, target, viewportHeight } = params;
  if (!isFiniteRect(origin) || !isFiniteRect(target) || !(viewportHeight > 0)) return 0;
  const originBottom = origin.y + origin.height;
  const targetBottom = target.y + target.height;
  const raw = originBottom - targetBottom;
  if (!Number.isFinite(raw) || raw >= -MIN_GLIDE_DELTA_PX) return 0;
  const minDelta = -Math.max(0, viewportHeight * 0.75);
  return Math.max(minDelta, raw);
}

/**
 * Computes the positive `translateY` starting offset for a shell command card
 * rising from the centered composer to the top of the transcript preview.
 */
export function planShellPreviewGlide(params: {
  source: DesktopTransitionRect | null | undefined;
  target: DesktopTransitionRect | null | undefined;
}): number {
  const { source, target } = params;
  if (!isFiniteRect(source) || !isFiniteRect(target)) return 0;
  const raw = source.y - target.y;
  if (!Number.isFinite(raw) || raw < MIN_GLIDE_DELTA_PX) return 0;
  return Math.min(600, raw);
}

type StagedComposerOrigin = Readonly<{
  rect: DesktopTransitionRect;
  viewport: Readonly<{ width: number; height: number }>;
  at: number;
}>;

const stagedComposerOrigins = new Map<string, StagedComposerOrigin>();

export function stageDesktopComposerGlideOrigin(
  windowId: string,
  origin: {
    rect: DesktopTransitionRect;
    viewport: { width: number; height: number };
    at?: number;
  },
): void {
  if (!windowId || !isFiniteRect(origin.rect)) return;
  stagedComposerOrigins.set(windowId, {
    rect: origin.rect,
    viewport: { width: origin.viewport.width, height: origin.viewport.height },
    at: origin.at ?? Date.now(),
  });
}

export function consumeDesktopComposerGlideOrigin(
  windowId: string,
  currentViewport: { width: number; height: number },
  now = Date.now(),
): DesktopTransitionRect | null {
  if (!windowId) return null;
  const entry = stagedComposerOrigins.get(windowId);
  if (!entry) return null;
  stagedComposerOrigins.delete(windowId);
  if (now - entry.at > COMPOSER_ORIGIN_TTL_MS) return null;
  if (
    Math.abs(currentViewport.width - entry.viewport.width) > 1 ||
    Math.abs(currentViewport.height - entry.viewport.height) > 1
  ) {
    return null;
  }
  return entry.rect;
}

export function clearDesktopComposerGlideOrigin(windowId: string): void {
  if (!windowId) return;
  stagedComposerOrigins.delete(windowId);
}
