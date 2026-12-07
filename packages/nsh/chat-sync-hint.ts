export type ChatSyncHintInput = {
  session: boolean; remote: boolean; active: boolean; operationReady: boolean; online: boolean;
  streamState: 'inactive' | 'connecting' | 'live' | 'disconnected'; loading: boolean; hasTranscript: boolean;
  messageReadError: string; activityFailed: boolean; authExpired: boolean; relayAuthFailed: boolean;
};

export const CHAT_SYNC_HINT_SHOW_DELAY_MS = 250;
export const CHAT_SYNC_HINT_HIDE_GRACE_MS = 800;

/**
 * Header-subtitle syncing whisper for NSH chat sessions (mirrors mobile WebView's
 * WeChat-style header subtitle while reconnecting or recovering missing output).
 */
export const shouldShowChatSyncHint = (i: ChatSyncHintInput): boolean =>
  i.session && i.active && !i.authExpired && !i.relayAuthFailed && (!i.operationReady || i.streamState === 'connecting' || i.streamState === 'disconnected' || (!i.remote && !i.online) || i.activityFailed || !!i.messageReadError || (i.loading && !i.hasTranscript));

export function createChatSyncHintSmoother(onChange: (visible: boolean) => void, options?: { showDelayMs?: number; hideGraceMs?: number }) {
  const showDelayMs = options?.showDelayMs ?? CHAT_SYNC_HINT_SHOW_DELAY_MS, hideGraceMs = options?.hideGraceMs ?? CHAT_SYNC_HINT_HIDE_GRACE_MS;
  let raw = false, visible = false, timer: ReturnType<typeof setTimeout> | undefined;
  const apply = () => { timer = undefined; if (visible !== raw) { visible = raw; onChange(visible); } };
  return {
    setRaw(next: boolean) {
      if (raw === next && (visible === next || timer !== undefined)) return;
      raw = next; clearTimeout(timer); timer = setTimeout(apply, raw ? showDelayMs : hideGraceMs);
    },
    cancel: () => { raw = false; clearTimeout(timer); timer = undefined; },
  };
}
