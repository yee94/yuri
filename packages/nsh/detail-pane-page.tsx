import { platform, safeArea, Text, View, type JSX } from 'nsh';
import type { NavPageProps } from 'nsh/base';
import { ChatHeaderBack, ChatHeaderClose } from './chat-header';
import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';
import { detailEdgeInsets } from './detail-chat-column';
import { paneNeighbors } from './wide-layout';

/**
 * `NavPage` stand-in for pages rendered inside the two-pane detail column. The column has no
 * system navigation bar, so pages draw their own header; system-header options are ignored.
 */
export function DetailPanePage(props: NavPageProps) {
  const content = props.children;
  return <View testID={props.testID} class={props.class} style={props.style}>{content}</View>;
}

type ColumnProps = { inset: () => number; children?: JSX.Element };

/** Centers docked page chrome (the composer) in a detail pane wider than the conversation column. */
export function DetailColumn(props: ColumnProps) {
  const content = props.children;
  return <View style={{ position: 'absolute', left: props.inset(), right: props.inset(), top: 0, bottom: 0, pointerEvents: 'box-none' }}>{content}</View>;
}

const PassThrough = (props: ColumnProps) => props.children ?? null;

/** Phones render chrome as-is; only the detail pane adds the centering frame. */
export const detailColumnFrame = (embedded: boolean) => embedded ? DetailColumn : PassThrough;

/** Title row for detail/side-pane pages without a system navigation bar; Back and Close are shown when relevant. */
export function DetailPaneHeader(props: { title: string; onBack?: () => void; leading?: JSX.Element; onClose?: () => void }) {
  const android = platform.os === 'android', layout = android ? androidChatHeaderLayout : chatHeaderLayout;
  const top = () => android ? Math.max(safeArea().top, layout.top) : safeArea().top + layout.top;
  const edges = () => detailEdgeInsets(safeArea(), true, paneNeighbors());
  const leftEdge = () => Math.max(layout.edge, edges().left), rightEdge = () => Math.max(layout.edge, edges().right);
  return <View testID="detail-pane-header" style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 2, paddingTop: top(), paddingLeft: leftEdge(), paddingRight: rightEdge(), pointerEvents: 'box-none' }}>
    <View class="flex-row items-center" style={{ height: layout.contentHeight, gap: layout.columnGap, pointerEvents: 'box-none' }}>
      <View class="items-start justify-center" style={{ width: layout.button, pointerEvents: 'box-none' }}><If when={!!props.onBack} else={props.leading}><ChatHeaderBack onPress={() => props.onBack?.()} /></If></View>
      <View class="flex-1 min-w-0 items-center justify-center" style={{ pointerEvents: 'none' }}><Text testID="detail-pane-header-title" class="font-semibold text-foreground text-center" style={{ fontSize: 15, lineHeight: 18, numberOfLines: 1 }}>{props.title}</Text></View>
      <View class="items-end justify-center" style={{ width: layout.button, pointerEvents: 'box-none' }}><If when={!!props.onClose}><ChatHeaderClose onPress={() => props.onClose?.()} /></If></View>
    </View>
  </View>;
}
