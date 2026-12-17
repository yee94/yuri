import { View } from 'nsh';
import type { NavPageProps } from 'nsh/base';

/**
 * `NavPage` stand-in for pages rendered inside the two-pane detail column. The column has no
 * system navigation bar, so pages draw their own header; system-header options are ignored.
 */
export function DetailPanePage(props: NavPageProps) {
  return <View testID={props.testID} class={props.class} style={props.style}>{props.children}</View>;
}
