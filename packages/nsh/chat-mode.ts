import { platform, safeArea, type ListContentStyle } from 'nsh';
import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';
import type { ChatTarget } from './model';
import { detailColumnInset } from './detail-chat-column';
import { nativeLayoutDensity } from './native-density';
import type { RemoteRuntimeTarget } from './runtime';

export type ChatModeKind = 'session' | 'assistant';
export type TranscriptDensityMetrics = Readonly<{ paddingHorizontal: number; paddingTop: number; gap: number }>;
export type ChatModeOptions = {
  isRemote?: boolean;
  /** Override UIKit navigation detection (defaults to iOS with major version > 0). */
  hasUIKitNavigation?: () => boolean;
  /** Live transcript density metrics (defaults to standard 100% layout density for current OS). */
  transcriptDensity?: () => TranscriptDensityMetrics;
  /** Set when the chat renders inside the two-pane detail column: no system navigation bar, pane-relative geometry. */
  embedded?: { paneWidth: () => number };
};
export type ChatModeAdapter = Readonly<{
  kind: ChatModeKind; isSession: boolean; isAssistant: boolean; isRemote: boolean; remote: RemoteRuntimeTarget | undefined;
  /** Stable string identity for remote sessions (`hubId:hostId:instanceId`), undefined otherwise. */
  remoteIdentity: string | undefined;
  /** Tuple form matching Chat scope keys (`[hubId, hostId, instanceId]` or `[]`). */
  remoteIdentityParts: readonly string[];
  usesIosBackButton: boolean; usesAndroidSessionHeader: boolean; usesIosNativeHeader: boolean;
  /** The header is drawn inside the page (Android, or any embedded detail pane) instead of a system navigation bar. */
  usesInPageHeader: boolean;
  estimatedItemSize: number; emptyStatePaddingBottom: number;
  headerBottom(): number; transcriptContentStyle(): ListContentStyle; transcriptContentWidth(): number | undefined; headerPaddingTop(): number;
}>;

const defaultHasUIKitNavigation = () => platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0;

/**
 * Strategy adapter encapsulating layout, navigation-header, and platform differences
 * across local session, remote session, and assistant (contact) chat targets.
 */
export function createChatModeAdapter(target: ChatTarget, options?: ChatModeOptions): ChatModeAdapter {
  const isSession = target.kind === 'session', remote = isSession ? target.remote : undefined;
  const readDensity = options?.transcriptDensity ?? (() => nativeLayoutDensity(100, platform.os).chat.transcript);
  const usesAndroidSessionHeader = isSession && platform.os === 'android';
  const embedded = options?.embedded;
  const usesIosNativeHeader = isSession && platform.os === 'ios' && !embedded;
  const usesInPageHeader = isSession && (platform.os === 'android' || !!embedded);
  const headerBottom = () => {
    const top = safeArea().top;
    if (!isSession) return Math.max(10, top) + 112;
    return usesAndroidSessionHeader ? Math.max(top, androidChatHeaderLayout.top) + androidChatHeaderLayout.contentHeight : top + chatHeaderLayout.top + chatHeaderLayout.contentHeight;
  };
  const transcriptContentStyle = (): ListContentStyle => {
    const transcript = readDensity(), column = embedded ? detailColumnInset(embedded.paneWidth(), !isSession) : 0;
    if (isSession) return column ? { ...transcript, paddingHorizontal: transcript.paddingHorizontal + column, gap: 0 } : { ...transcript, gap: 0 };
    const insets = safeArea();
    return { ...transcript, paddingHorizontal: undefined, paddingLeft: transcript.paddingHorizontal + (embedded ? 0 : insets.left) + column, paddingRight: transcript.paddingHorizontal + insets.right + column };
  };
  const transcriptContentWidth = (): number | undefined => {
    if (!embedded) return undefined;
    const paneWidth = embedded.paneWidth();
    if (!(Number.isFinite(paneWidth) && paneWidth > 0)) return undefined;
    const style = transcriptContentStyle();
    const horizontal = typeof style.paddingHorizontal === 'number'
      ? style.paddingHorizontal * 2
      : (typeof style.paddingLeft === 'number' ? style.paddingLeft : 0)
        + (typeof style.paddingRight === 'number' ? style.paddingRight : 0);
    const inner = paneWidth - horizontal;
    return inner > 0 ? inner : undefined;
  };
  return Object.freeze({
    kind: target.kind, isSession, isAssistant: !isSession, isRemote: options?.isRemote ?? !!remote, remote,
    remoteIdentity: remote ? `${remote.hubId}:${remote.hostId}:${remote.instanceId}` : undefined,
    remoteIdentityParts: remote ? [remote.hubId, remote.hostId, remote.instanceId] : [],
    usesIosBackButton: usesIosNativeHeader && (options?.hasUIKitNavigation ?? defaultHasUIKitNavigation)(),
    usesAndroidSessionHeader, usesIosNativeHeader, usesInPageHeader,
    estimatedItemSize: isSession ? 260 : 120, emptyStatePaddingBottom: isSession ? 0 : 64,
    headerBottom, transcriptContentStyle, transcriptContentWidth,
    // NSH scroll views never take UIKit's automatic insets, so a transparent navigation bar needs this too.
    headerPaddingTop: headerBottom,
  });
}
