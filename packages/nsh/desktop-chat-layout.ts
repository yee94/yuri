/**
 * Responsive desktop session column geometry aligned with Electron (`packages/ui/src/styles/typography.css`,
 * `packages/ui/src/index.css`, and `packages/ui/src/components/views/ChatView.tsx`).
 *
 * Uses CSS border-box semantics: `paddingInline` sits inside `maxWidth` so total column outer width
 * never exceeds `min(paneWidth - rightReserve, maxWidth)`.
 */

export const DESKTOP_CHAT_COLUMN_MAX_WIDTH = 800;
export const DESKTOP_CHAT_COLUMN_MAX_WIDTH_LARGE = 960; // 60rem at viewport >= 1600px
export const DESKTOP_CHAT_COLUMN_WIDE_MAX_WIDTH = 1024; // 64rem at viewport < 1600px
export const DESKTOP_CHAT_COLUMN_WIDE_MAX_WIDTH_LARGE = 1152; // 72rem at viewport >= 1600px
const DESKTOP_CHAT_LARGE_VIEWPORT_MIN_WIDTH = 1600;
const DESKTOP_CHAT_DESKTOP_PADDING_MIN_WIDTH = 1024;

const DESKTOP_WORK_STATUS_INLINE_WIDTH = 196;
const DESKTOP_WORK_STATUS_SCROLLBAR_LANE = 14;
export const DESKTOP_WORK_STATUS_RESERVE = DESKTOP_WORK_STATUS_INLINE_WIDTH + DESKTOP_WORK_STATUS_SCROLLBAR_LANE;

export const DESKTOP_ASSISTANT_CHAT_MAX_WIDTH = 728; // 45.5rem (--contact-column-width)
export const DESKTOP_CHAT_COLUMN_WIDTH_BUCKET_PX = 24;

export type DesktopChatColumnLayout = {
  /** Outer column maximum width (border-box, includes horizontal padding). */
  maxWidth: number;
  /** Horizontal padding inside the column (matches typography.css `padding-inline`). */
  paddingInline: number;
  /** Right inset reserved for inline WorkStatusPanel + scrollbar lane (0 or 210). */
  rightReserve: number;
};

function resolvePaddingScale(paddingPercent?: number): number {
  if (typeof paddingPercent !== 'number' || !Number.isFinite(paddingPercent)) return 1;
  const clamped = Math.min(200, Math.max(50, paddingPercent));
  return Math.sqrt(clamped / 100);
}

export function resolveDesktopChatMaxWidth(options: {
  windowWidth: number;
  wideChatLayout?: boolean;
  assistantSurface?: boolean;
}): number {
  if (options.assistantSurface) return DESKTOP_ASSISTANT_CHAT_MAX_WIDTH;
  const largeViewport =
    Number.isFinite(options.windowWidth) && options.windowWidth >= DESKTOP_CHAT_LARGE_VIEWPORT_MIN_WIDTH;
  if (options.wideChatLayout) {
    return largeViewport ? DESKTOP_CHAT_COLUMN_WIDE_MAX_WIDTH_LARGE : DESKTOP_CHAT_COLUMN_WIDE_MAX_WIDTH;
  }
  return largeViewport ? DESKTOP_CHAT_COLUMN_MAX_WIDTH_LARGE : DESKTOP_CHAT_COLUMN_MAX_WIDTH;
}

export function resolveDesktopChatPaddingInline(options: {
  windowWidth: number;
  paddingPercent?: number;
  assistantSurface?: boolean;
  contextPanel?: boolean;
  miniChat?: boolean;
}): number {
  if (options.assistantSurface) return 16;
  const scale = resolvePaddingScale(options.paddingPercent);
  if (options.contextPanel) return Math.round(16 * scale);
  const w = options.windowWidth;
  if (!(Number.isFinite(w) && w > 0)) {
    return Math.round((options.miniChat ? 12 : 24) * scale);
  }
  const base =
    w >= DESKTOP_CHAT_DESKTOP_PADDING_MIN_WIDTH
      ? Math.min(24, Math.max(16, w * 0.025))
      : Math.min(16, Math.max(12, w * 0.025));
  return Math.round(base * scale);
}

export function resolveDesktopChatColumnLayout(options: {
  windowWidth: number;
  paddingPercent?: number;
  wideChatLayout?: boolean;
  assistantSurface?: boolean;
  contextPanel?: boolean;
  miniChat?: boolean;
  workStatusInline?: boolean;
}): DesktopChatColumnLayout {
  const maxWidth = resolveDesktopChatMaxWidth(options);
  const paddingInline = resolveDesktopChatPaddingInline(options);
  const rightReserve =
    !options.assistantSurface && !options.contextPanel && !options.miniChat && options.workStatusInline
      ? DESKTOP_WORK_STATUS_RESERVE
      : 0;
  return { maxWidth, paddingInline, rightReserve };
}

export function resolveDesktopChatContentWidth(
  paneWidth: number,
  layout: Pick<DesktopChatColumnLayout, 'maxWidth' | 'paddingInline' | 'rightReserve'>,
): number {
  if (!(Number.isFinite(paneWidth) && paneWidth > 0)) return 0;
  const available = Math.max(0, paneWidth - Math.max(0, layout.rightReserve));
  const columnBoxWidth = Math.min(available, layout.maxWidth);
  return Math.max(0, columnBoxWidth - layout.paddingInline * 2);
}

export function quantizeDesktopChatContentWidth(
  paneWidth: number,
  layout: Pick<DesktopChatColumnLayout, 'maxWidth' | 'paddingInline' | 'rightReserve'>,
  bucketPx = DESKTOP_CHAT_COLUMN_WIDTH_BUCKET_PX,
): number {
  const contentWidth = resolveDesktopChatContentWidth(paneWidth, layout);
  const maxContentWidth = Math.max(0, layout.maxWidth - layout.paddingInline * 2);
  if (contentWidth >= maxContentWidth) return maxContentWidth;
  return Math.round(contentWidth / bucketPx) * bucketPx;
}

export function resolveDesktopChatColumnLeft(
  paneWidth: number,
  layout: Pick<DesktopChatColumnLayout, 'maxWidth' | 'rightReserve'>,
): number {
  if (!(Number.isFinite(paneWidth) && paneWidth > 0)) return 0;
  const available = Math.max(0, paneWidth - Math.max(0, layout.rightReserve));
  const columnBoxWidth = Math.min(available, layout.maxWidth);
  return Math.max(0, (available - columnBoxWidth) / 2);
}
