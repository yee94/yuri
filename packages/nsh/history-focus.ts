export type NativeHistoryFocusState = Readonly<{ status: 'idle' | 'loading' | 'revealed' | 'error' | 'not-found' | 'hidden' | 'cancelled'; messageID: string | null; error: 'history' | 'load' | 'reveal' | 'invalid-target' | null; loads: number }>;

type HistoryFocusSource = {
  current: () => boolean;
  /** Stable Host/Chat/history-reset identity, not a new object on every read. */ scope: () => string | number;
  /** Membership in the actual displayed rows, including their grouped messages. */ hasMessage: (messageID: string) => boolean;
  /** Exact authority membership in the staged-revert hidden range; never ID order. */ isHidden: (messageID: string) => boolean;
  more: () => boolean; olderLoading: () => boolean; historyError: () => string;
  /** Must join an existing older flight and resolve after authority/error is applied. */ loadOlder: () => Promise<void>;
  /** True only when the current List's scrollToIndex command was issued. */ reveal: (messageID: string) => boolean;
  changed?: (state: NativeHistoryFocusState) => void;
};
type FocusRequest = { messageID: string; scope: string | number; loads: number; retryHistoryError: boolean; cancelled: Promise<void>; cancel: () => void; promise?: Promise<NativeHistoryFocusState> };

/** Explicit navigation only; NSH List owns geometry and all scroll writes. */
export function createNativeHistoryFocus(source: HistoryFocusSource) {
  let snapshot: NativeHistoryFocusState = { status: 'idle', messageID: null, error: null, loads: 0 }, active: FocusRequest | undefined, pageFlight: Promise<void> | undefined;
  const current = (req: FocusRequest) => active === req && source.current() && req.scope === source.scope();
  const publish = (state: NativeHistoryFocusState) => { snapshot = state; source.changed?.(state); };
  const finish = (req: FocusRequest, status: NativeHistoryFocusState['status'], error: NativeHistoryFocusState['error'] = null) => {
    const state = { status, messageID: req.messageID, error, loads: req.loads };
    if (active === req) { if (status === 'cancelled') active = undefined; publish(state); }
    return state;
  };
  const page = (req: FocusRequest) => pageFlight ??= Promise.resolve().then(() => { if (current(req)) return source.loadOlder(); }).finally(() => { pageFlight = undefined; });

  async function drive(req: FocusRequest): Promise<NativeHistoryFocusState> {
    if (!req.messageID) return finish(req, 'error', 'invalid-target');
    for (;;) {
      if (!current(req)) return finish(req, 'cancelled');
      if (source.isHidden(req.messageID)) return finish(req, 'hidden');
      const waiting = !!pageFlight || source.olderLoading();
      if (!waiting && source.hasMessage(req.messageID)) {
        try { return !current(req) ? finish(req, 'cancelled') : source.reveal(req.messageID) ? (current(req) ? finish(req, 'revealed') : finish(req, 'cancelled')) : finish(req, 'error', 'reveal'); }
        catch { return current(req) ? finish(req, 'error', 'reveal') : finish(req, 'cancelled'); }
      }
      if (!waiting) { if (source.historyError() && !req.retryHistoryError) return finish(req, 'error', 'history'); if (!source.more()) return finish(req, 'not-found'); }
      req.retryHistoryError = false;
      try { await Promise.race([page(req), req.cancelled]); } catch { return current(req) ? finish(req, 'error', 'load') : finish(req, 'cancelled'); }
      if (!current(req)) return finish(req, 'cancelled');
      if (source.historyError()) return finish(req, 'error', 'history');
      if (source.olderLoading()) return finish(req, 'error', 'load');
      publish({ status: 'loading', messageID: req.messageID, error: null, loads: ++req.loads });
    }
  }
  function start(messageID: string, retry = false): Promise<NativeHistoryFocusState> {
    if (!retry && active?.messageID === messageID && active.scope === source.scope() && active.promise) return active.promise;
    active?.cancel();
    let cancel!: () => void;
    const req: FocusRequest = { messageID, scope: source.scope(), loads: 0, retryHistoryError: retry, cancelled: new Promise<void>(r => { cancel = r; }), cancel };
    active = req; req.promise = Promise.resolve().then(() => drive(req));
    publish({ status: 'loading', messageID, error: null, loads: 0 });
    return req.promise;
  }
  return {
    state: () => snapshot, focus: (messageID: string) => start(messageID),
    retry: () => snapshot.messageID && ['error', 'not-found', 'hidden'].includes(snapshot.status) ? start(snapshot.messageID, true) : Promise.resolve(snapshot),
    cancel() { active?.cancel(); active = undefined; if (snapshot.messageID && snapshot.status !== 'cancelled') publish({ ...snapshot, status: 'cancelled', error: null }); },
  };
}
