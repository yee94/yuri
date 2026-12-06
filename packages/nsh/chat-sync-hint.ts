export type ChatSyncHintInput = {
  session: boolean;
  remote: boolean;
  active: boolean;
  operationReady: boolean;
  online: boolean;
  streamState: 'inactive' | 'connecting' | 'live' | 'disconnected';
  loading: boolean;
  hasTranscript: boolean;
  messageReadError: string;
  activityFailed: boolean;
  authExpired: boolean;
  relayAuthFailed: boolean;
};

export const CHAT_SYNC_HINT_SHOW_DELAY_MS = 250;
export const CHAT_SYNC_HINT_HIDE_GRACE_MS = 800;

/**
 * Header-subtitle syncing whisper for NSH chat sessions (mirrors mobile WebView's
 * WeChat-style header subtitle while reconnecting or recovering missing output).
 */
export function shouldShowChatSyncHint(input: ChatSyncHintInput): boolean {
  if (!input.session || !input.active) return false;
  if (input.authExpired || input.relayAuthFailed) return false;
  if (!input.operationReady) return true;
  if (input.streamState === 'connecting' || input.streamState === 'disconnected') return true;
  if (!input.remote && !input.online) return true;
  if (input.activityFailed) return true;
  if (input.messageReadError) return true;
  if (input.loading && !input.hasTranscript) return true;
  return false;
}

export function createChatSyncHintSmoother(
  onChange: (visible: boolean) => void,
  options?: { showDelayMs?: number; hideGraceMs?: number },
) {
  const showDelayMs = options?.showDelayMs ?? CHAT_SYNC_HINT_SHOW_DELAY_MS;
  const hideGraceMs = options?.hideGraceMs ?? CHAT_SYNC_HINT_HIDE_GRACE_MS;
  let raw = false;
  let visible = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const apply = () => {
    timer = undefined;
    if (visible === raw) return;
    visible = raw;
    onChange(visible);
  };

  return {
    setRaw(next: boolean) {
      if (raw === next && (visible === next || timer !== undefined)) return;
      raw = next;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(apply, raw ? showDelayMs : hideGraceMs);
    },
    cancel() {
      raw = false;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
