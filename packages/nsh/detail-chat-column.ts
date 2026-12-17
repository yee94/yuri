import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';
import { resolveDesktopChatMaxWidth } from './desktop-chat-layout';

/** Side inset that centers the conversation column inside a detail pane wider than the column cap. */
export function detailColumnInset(paneWidth: number, assistant: boolean): number {
  if (!(Number.isFinite(paneWidth) && paneWidth > 0)) return 0;
  const maxWidth = resolveDesktopChatMaxWidth({ windowWidth: paneWidth, assistantSurface: assistant });
  return Math.max(0, Math.floor((paneWidth - maxWidth) / 2));
}

/** Sub-agent conversations stack over their parent in the detail pane; the root conversation has no back. */
export const detailBackVisible = (depth: number): boolean => depth > 1;

/** Safe-area insets for an embedded pane; borders shared with an adjacent column drop their outer inset. */
export const detailEdgeInsets = (
  safe: Readonly<{ left: number; right: number }>,
  embedded: boolean,
  neighbors?: Readonly<{ hasLeftNeighbor?: boolean; hasRightNeighbor?: boolean }>,
) => {
  if (!embedded) return { left: safe.left, right: safe.right };
  const hasLeft = neighbors?.hasLeftNeighbor ?? true;
  const hasRight = neighbors?.hasRightNeighbor ?? false;
  return { left: hasLeft ? 0 : safe.left, right: hasRight ? 0 : safe.right };
};

/** Height the page-drawn detail header occupies from the top edge, matching the system-bar layouts it replaces. */
export const detailHeaderHeight = (os: string, safeTop: number): number =>
  os === 'android' ? Math.max(safeTop, androidChatHeaderLayout.top) + androidChatHeaderLayout.contentHeight : safeTop + chatHeaderLayout.top + chatHeaderLayout.contentHeight;
