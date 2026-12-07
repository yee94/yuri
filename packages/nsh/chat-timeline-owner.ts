export type TimelineAuthority = { current: () => boolean };
export type TimelineAction = 'revert' | 'fork';
export type NativeTimelineState = Readonly<{ generation: number; phase: 'closed' | 'opening' | 'open' | 'closing'; pending: 'older' | 'goto' | 'latest' | TimelineAction | null; messageID: string | null; error: unknown }>;

/** Presentation and action lifetime only. Chat retains all data and write authority. */
export function createNativeTimelineOwner(changed: (state: NativeTimelineState) => void) {
  let state: NativeTimelineState = { generation: 0, phase: 'closed', pending: null, messageID: null, error: null };
  let authority: TimelineAuthority | null = null, queued = false, alive = true, continuation: (() => void) | undefined;
  const publish = (patch: Partial<NativeTimelineState>) => { state = { ...state, ...patch }; changed(state); };
  const current = () => alive && authority?.current() === true, interactive = () => current() && state.phase === 'open';
  const open = () => {
    if (!current()) return;
    if (state.phase === 'closing') { queued = true; return; }
    if (state.phase === 'closed') publish({ generation: state.generation + 1, phase: 'opening', pending: null, messageID: null, error: null });
  };
  const close = (force = false) => {
    if (state.phase === 'closed' || state.phase === 'closing' || (!force && state.pending)) return false;
    publish({ phase: 'closing' }); return true;
  };
  return {
    snapshot: () => state, interactive, close,
    replaceAuthority(next: TimelineAuthority | null) {
      if (authority === next) return;
      authority = next; queued = false; continuation = undefined;
      // Revocation is immediate. Keep the old root until UIKit acknowledges dismissal.
      close(true);
    },
    request: (v: boolean) => { if (v) open(); else { queued = false; close(); } },
    opened: (gen: number) => { if (gen === state.generation && state.phase === 'opening' && current()) publish({ phase: 'open' }); },
    closed(gen: number) {
      if (gen !== state.generation || state.phase !== 'closing') return;
      const next = continuation; continuation = undefined;
      publish({ phase: 'closed', pending: null, messageID: null });
      if (current()) next?.();
      if (queued) { queued = false; open(); }
    },
    async run(kind: NonNullable<NativeTimelineState['pending']>, messageID: string | null, execute: (valid: () => boolean) => Promise<false | void | (() => void)>, dismiss: () => void) {
      if (!interactive() || state.pending) return false;
      const captured = authority, gen = state.generation, valid = () => current() && authority === captured && state.generation === gen && state.phase === 'open';
      publish({ pending: kind, messageID, error: null });
      try {
        const res = await execute(valid); if (!valid() || res === false) return false;
        if (kind !== 'older') { continuation = typeof res === 'function' ? res : undefined; publish({ pending: null }); close(); dismiss(); }
        return true;
      } catch (error) { if (valid()) publish({ error }); return false; }
      finally { if (valid()) publish({ pending: null, messageID: null }); }
    },
    dispose: () => { alive = false; queued = false; continuation = undefined; authority = null; },
  };
}
