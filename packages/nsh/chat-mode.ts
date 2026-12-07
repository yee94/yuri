import { platform, safeArea, type ListContentStyle } from 'nsh';
import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';
import type { ChatTarget } from './model';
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
};
export type ChatModeAdapter = Readonly<{
  kind: ChatModeKind; isSession: boolean; isAssistant: boolean; isRemote: boolean; remote: RemoteRuntimeTarget | undefined;
  /** Stable string identity for remote sessions (`hubId:hostId:instanceId`), undefined otherwise. */
  remoteIdentity: string | undefined;
  /** Tuple form matching Chat scope keys (`[hubId, hostId, instanceId]` or `[]`). */
  remoteIdentityParts: readonly string[];
  usesIosBackButton: boolean; usesAndroidSessionHeader: boolean; usesIosNativeHeader: boolean;
  estimatedItemSize: number; emptyStatePaddingBottom: number;
  headerBottom(): number; transcriptContentStyle(): ListContentStyle; headerPaddingTop(): number;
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
  const usesIosNativeHeader = isSession && platform.os === 'ios';
  const headerBottom = () => {
    const top = safeArea().top;
    if (!isSession) return Math.max(10, top) + 112;
    return usesAndroidSessionHeader ? Math.max(top, androidChatHeaderLayout.top) + androidChatHeaderLayout.contentHeight : top + chatHeaderLayout.top + chatHeaderLayout.contentHeight;
  };
  const transcriptContentStyle = (): ListContentStyle => {
    const transcript = readDensity();
    if (isSession) return { ...transcript, gap: 0 };
    const insets = safeArea();
    return { ...transcript, paddingHorizontal: undefined, paddingLeft: transcript.paddingHorizontal + insets.left, paddingRight: transcript.paddingHorizontal + insets.right };
  };
  return Object.freeze({
    kind: target.kind, isSession, isAssistant: !isSession, isRemote: options?.isRemote ?? !!remote, remote,
    remoteIdentity: remote ? `${remote.hubId}:${remote.hostId}:${remote.instanceId}` : undefined,
    remoteIdentityParts: remote ? [remote.hubId, remote.hostId, remote.instanceId] : [],
    usesIosBackButton: usesIosNativeHeader && (options?.hasUIKitNavigation ?? defaultHasUIKitNavigation)(),
    usesAndroidSessionHeader, usesIosNativeHeader,
    estimatedItemSize: isSession ? 260 : 120, emptyStatePaddingBottom: isSession ? 0 : 64,
    headerBottom, transcriptContentStyle,
    // NSH scroll views never take UIKit's automatic insets, so a transparent navigation bar needs this too.
    headerPaddingTop: headerBottom,
  });
}
