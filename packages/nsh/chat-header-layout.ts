import { nativeControlScale } from './native-density';

/** MobileDetailNavigation: 2.5rem disc, 2.75rem leading column, 3.5rem content,
 * .25rem top/column gap/title inset, 1rem edges. Native keeps the measured 41pt disc.
 */
export const chatHeaderLayout = {
  button: 41,
  edge: 16,
  leadingColumn: 41 * 2.75 / 2.5,
  contentHeight: 41 * 3.5 / 2.5,
  top: 41 * .25 / 2.5,
  columnGap: 41 * .25 / 2.5,
  titleInset: 41 * .25 / 2.5,
  actionGap: 8,
};

/** Web's default mobile detail navigation, in Android density-independent units. */
export const androidChatHeaderLayout = {
  ...chatHeaderLayout,
  button: 40 * nativeControlScale,
  leadingColumn: 44 * nativeControlScale,
  contentHeight: 56 * nativeControlScale,
  top: 4,
  columnGap: 4,
  titleInset: 4,
  titleSize: 15,
  titleMaxWidth: 288,
};

/** Keep the capsule centered on the screen while reserving the same space on both sides. */
export function chatHeaderTitleWidth(width: number, leftInset: number, rightInset: number) {
  const edge = Math.max(chatHeaderLayout.edge, leftInset, rightInset);
  const side = edge + 44 + chatHeaderLayout.actionGap;
  return Math.max(0, Math.min(320, width * .56, width - 2 * side));
}
