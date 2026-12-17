import { platform, safeArea, Text, View, type JSX } from 'nsh';
import type { NavPageProps } from 'nsh/base';
import { ChatHeaderBack } from './chat-header';
import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';
import { detailEdgeInsets } from './detail-chat-column';

/**
 * `NavPage` stand-in for pages rendered inside the two-pane detail column. The column has no
 * system navigation bar, so pages draw their own header; system-header options are ignored.
 */
export function DetailPanePage(props: NavPageProps) {
  return <View testID={props.testID} class={props.class} style={props.style}>{props.children}</View>;
}

type ColumnProps = { inset: () => number; children?: JSX.Element };

/** Centers docked page chrome (the composer) in a detail pane wider than the conversation column. */
export function DetailColumn(props: ColumnProps) {
  return <View style={{ position: 'absolute', left: props.inset(), right: props.inset(), top: 0, bottom: 0, pointerEvents: 'box-none' }}>{props.children}</View>;
}

const PassThrough = (props: ColumnProps) => <>{props.children}</>;

/** Phones render chrome as-is; only the detail pane adds the centering frame. */
export const detailColumnFrame = (embedded: boolean) => embedded ? DetailColumn : PassThrough;

/** Title row for detail-pane pages without a system navigation bar; Back is shown only when there is somewhere to go. */
export function DetailPaneHeader(props: { title: string; onBack?: () => void }) {
  const android = platform.os === 'android', layout = android ? androidChatHeaderLayout : chatHeaderLayout;
  const top = () => android ? Math.max(safeArea().top, layout.top) : safeArea().top + layout.top;
  const edge = () => Math.max(layout.edge, detailEdgeInsets(safeArea(), true).right);
  return <View testID="detail-pane-header" style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 2, paddingTop: top(), paddingHorizontal: edge(), pointerEvents: 'box-none' }}>
    <View class="flex-row items-center" style={{ height: layout.contentHeight, gap: layout.columnGap, pointerEvents: 'box-none' }}>
      <View class="items-start justify-center" style={{ width: layout.button, pointerEvents: 'box-none' }}><If when={!!props.onBack}><ChatHeaderBack onPress={() => props.onBack?.()} /></If></View>
      <View class="flex-1 min-w-0 items-center justify-center" style={{ pointerEvents: 'none' }}><Text testID="detail-pane-header-title" class="font-semibold text-foreground text-center" style={{ fontSize: 15, lineHeight: 18, numberOfLines: 1 }}>{props.title}</Text></View>
      <View style={{ width: layout.button }} />
    </View>
  </View>;
}
