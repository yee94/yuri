import { untracked } from 'nsh';
import type { Submission } from './model';
import type { CapturedHostOperation, SendOptions } from './state';

export type DesktopFirstSendChat = {
  draftStatus: () => 'loading' | 'ready' | 'error';
  pendingSend: () => Submission | null;
  sending: () => boolean;
  error: () => string;
  retainFirstSend: (inputID: string, leaseCurrent: () => boolean) => () => void;
  retrySend: (options?: SendOptions) => Promise<boolean | undefined>;
};

export type DesktopFirstSendResult =
  | { kind: 'sent' }
  | { kind: 'already-cleared' }
  | { kind: 'failed'; silent: boolean };

export type DesktopFirstSendControllerOptions = {
  messageID: string;
  chat: DesktopFirstSendChat;
  captureHostOperation: () => CapturedHostOperation;
  hasActiveLane: () => boolean;
  mounted: () => boolean;
  prepare?: (request: CapturedHostOperation['request']) => SendOptions['prepare'];
  maxPreDispatchRetries?: number;
  retryDelayMs?: number;
  onSettled: (result: DesktopFirstSendResult) => void;
};

export type DesktopFirstSendController = {
  /** Reactive trigger called from an effect; safe to re-run while waiting for readiness. */
  trigger: () => void;
  /** Cancel pending retry timers on unmount without aborting an in-flight retained send. */
  dispose: () => void;
};

const DEFAULT_MAX_PRE_DISPATCH_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 120;

export function createDesktopFirstSendController(
  options: DesktopFirstSendControllerOptions,
): DesktopFirstSendController {
  const maxRetries = Math.max(0, options.maxPreDispatchRetries ?? DEFAULT_MAX_PRE_DISPATCH_RETRIES);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  let settled = false;
  let inFlight = false;
  let disposed = false;
  let preDispatchRetries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const settle = (result: DesktopFirstSendResult) => {
    if (settled) return;
    settled = true;
    clearRetryTimer();
    options.onSettled(result);
  };

  function startAttempt() {
    if (settled || inFlight || disposed) return;
    const pending = untracked(options.chat.pendingSend);
    if (!pending || pending.id !== options.messageID) {
      settle({ kind: 'already-cleared' });
      return;
    }
    if (untracked(options.chat.sending)) return;
    const hostOp = options.captureHostOperation();
    if (!hostOp.current()) return;

    let releaseFirstSend: (() => void) | undefined;
    try {
      releaseFirstSend = options.chat.retainFirstSend(options.messageID, () => hostOp.current());
    } catch {
      return;
    }

    inFlight = true;
    const sendPrepare = options.prepare?.(hostOp.request);
    void options.chat
      .retrySend(sendPrepare ? { prepare: sendPrepare } : undefined)
      .then(
        ok => {
          releaseFirstSend?.();
          releaseFirstSend = undefined;
          inFlight = false;

          if (ok === true) {
            settle({ kind: 'sent' });
            return;
          }

          const nextPending = untracked(options.chat.pendingSend);
          const hasError = Boolean(untracked(options.chat.error));
          if (!nextPending || nextPending.id !== options.messageID) {
            settle(ok === undefined ? { kind: 'already-cleared' } : { kind: 'failed', silent: !hasError });
            return;
          }

          // Never auto-retry once writeAhead marked uncertain=true or after a real failure was recorded.
          const canAutoRetry =
            !disposed &&
            options.mounted() &&
            !hasError &&
            nextPending.uncertain === false &&
            untracked(options.chat.draftStatus) === 'ready' &&
            hostOp.current() &&
            preDispatchRetries < maxRetries;

          if (canAutoRetry) {
            preDispatchRetries += 1;
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              startAttempt();
            }, retryDelayMs * preDispatchRetries);
            return;
          }

          settle({ kind: 'failed', silent: !hasError });
        },
        () => {
          releaseFirstSend?.();
          releaseFirstSend = undefined;
          inFlight = false;
          settle({ kind: 'failed', silent: !untracked(options.chat.error) });
        },
      );
  }

  return {
    trigger() {
      if (settled || inFlight || disposed || retryTimer !== undefined) return;
      const draftStatus = options.chat.draftStatus();
      const pending = options.chat.pendingSend();
      const sending = options.chat.sending();
      const laneReady = options.hasActiveLane();
      if (draftStatus !== 'ready') return;
      if (!pending || pending.id !== options.messageID) {
        untracked(() => settle({ kind: 'already-cleared' }));
        return;
      }
      if (sending || !laneReady) return;
      untracked(startAttempt);
    },
    dispose() {
      disposed = true;
      clearRetryTimer();
    },
  };
}
