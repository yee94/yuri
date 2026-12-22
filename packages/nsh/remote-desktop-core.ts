/** Native desktop bridge contract. Credentials, socket bytes and reconnects stay in Swift. */
import { record as object } from './model';

export type RemoteDesktopInput = { type: 'pointer'; action: 'down' | 'up' | 'move' | 'click' | 'right'; x: number; y: number } | { type: 'scroll'; dx: number; dy: number } | { type: 'text'; text: string } | { type: 'key'; key: string } | { type: 'release' };
export type RemoteDesktopFrame = { owner: string; id: number; source: string; width: number; height: number };
export type RemoteDesktopFrameSlot = 0 | 1;
export type RemoteDesktopFrameBufferState = { slots: readonly [RemoteDesktopFrame | undefined, RemoteDesktopFrame | undefined]; visible?: RemoteDesktopFrameSlot; loading?: RemoteDesktopFrameSlot };
export type RemoteDesktopState = { phase: 'connecting' | 'live' | 'closed' | 'paused'; code?: string; frame?: RemoteDesktopFrame };
export type RemoteDesktopCall = (name: string, body: Record<string, unknown>) => Promise<unknown>;

const unit = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;
const textChunk = 1024;
const keys = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Delete', 'Home', 'End', 'PageUp', 'PageDown']);
const terminalCodes = new Set(['disabled', 'unsupported', 'helper_unavailable', 'authentication_required', 'permission_denied', 'runtime_changed']);

/** Same bounded input vocabulary as the authenticated Host's protocol.js, checked again by Swift. */
export const validRemoteDesktopInput = (input: RemoteDesktopInput): boolean =>
  input.type === 'release' ? true
    : input.type === 'pointer' ? ['down', 'up', 'move', 'click', 'right'].includes(input.action) && unit(input.x) && unit(input.y)
    : input.type === 'scroll' ? Number.isFinite(input.dx) && Number.isFinite(input.dy) && Math.abs(input.dx) <= 1000 && Math.abs(input.dy) <= 1000
    : input.type === 'text' ? input.text.length > 0 && input.text.length <= textChunk
    : input.type === 'key' && keys.has(input.key);

/** The hidden native editor reports its entire value, including edits queued before a clear lands. */
export function createRemoteDesktopKeyboard(send: (input: RemoteDesktopInput) => void, clearPrefix: (units: number) => void) {
  let sentUnits = 0, composing = false, pending: string | undefined;
  const commit = (value: string) => {
    const previous = sentUnits;
    sentUnits = value.length;
    for (let start = previous; start < value.length;) {
      let end = Math.min(start + textChunk, value.length);
      if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
      send({ type: 'text', text: value.slice(start, end) });
      start = end;
    }
    // Only one deletion at a time. Its change event may still contain a later, already sent edit.
    if (sentUnits && (!previous || sentUnits < previous)) clearPrefix(sentUnits);
  };
  return {
    change(value: string) {
      if (composing) pending = value;
      else commit(value);
    },
    composition(active: boolean) {
      composing = active;
      if (!active && pending !== undefined) {
        commit(pending);
        pending = undefined;
      }
    },
    key(key: string) {
      if (!composing && (key === 'Enter' || (key === 'Backspace' && !sentUnits))) send({ type: 'key', key });
    },
  };
}

const isValidFrame = (e: Record<string, unknown>) =>
  Number.isSafeInteger(e.frame) && Number(e.frame) > 0 && typeof e.source === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(e.source) && e.source.length <= 700_000
  && Number.isInteger(e.width) && Number.isInteger(e.height) && Number(e.width) > 0 && Number(e.height) > 0 && Number(e.width) <= 2560 && Number(e.height) <= 2560 && Number(e.width) * Number(e.height) <= 2560 * 1440;

let nextOwner = 0;
/** Page-local owner fence; never opens a socket or retains an endpoint in QuickJS. */
export function createRemoteDesktopSession(options: { scopeKey: string; call: RemoteDesktopCall; subscribe: (listener: (event: unknown) => void) => () => void; changed: (state: RemoteDesktopState) => void }) {
  let owner: string | undefined, active = false, disposed = false, changedHost = false, terminal = false, zoomed = false, acknowledged: string | undefined;
  let state: RemoteDesktopState = { phase: 'paused' };
  const publish = (v: RemoteDesktopState) => { state = v; options.changed(v); }, current = (id: string) => !disposed && active && owner === id && !changedHost;
  const failClose = () => { stop(); publish({ phase: 'closed', code: 'connection_failed' }); };
  const stop = () => {
    const prev = owner; owner = undefined;
    if (prev) void options.call('remoteDesktop.close', { owner: prev }).catch(() => {
      // Swift independently stops on background, Host invalidation and socket liveness failure.
      // A rejected close is observable; it must not report a successful closed session.
      if (!disposed && !owner && !changedHost) publish({ phase: 'closed', code: 'connection_failed' });
    });
  };
  const start = () => {
    if (disposed || changedHost || terminal || !active || owner) return;
    const id = owner = `desktop-${++nextOwner}`; publish({ phase: 'connecting' });
    void options.call('remoteDesktop.open', { owner: id, zoomed }).catch(() => { if (current(id)) failClose(); });
  };
  const unsubscribe = options.subscribe(value => {
    const e = object(value); if (typeof e.owner !== 'string' || !current(e.owner)) return;
    if (e.type === 'frame') {
      if (!isValidFrame(e)) { failClose(); return; }
      if (!state.frame || Number(e.frame) > state.frame.id) publish({ ...state, frame: { owner: e.owner, id: Number(e.frame), source: e.source as string, width: Number(e.width), height: Number(e.height) } });
    } else if (e.type === 'state' && ['connecting', 'live', 'closed', 'paused'].includes(String(e.phase))) {
      const phase = e.phase as RemoteDesktopState['phase'];
      if (phase === 'closed' && typeof e.code === 'string' && terminalCodes.has(e.code)) { terminal = true; if (e.code === 'runtime_changed') { changedHost = true; stop(); } }
      // Never keep a stale screen visible/interactive during reconnect, revocation or background.
      publish({ phase, ...(typeof e.code === 'string' ? { code: e.code } : {}), ...(phase === 'live' ? { frame: state.frame } : {}) });
    }
  });
  return {
    setActive(value: boolean, scopeKey = options.scopeKey) {
      if (disposed) return;
      if (scopeKey !== options.scopeKey) { changedHost = true; active = false; stop(); publish({ phase: 'closed', code: 'runtime_changed' }); return; }
      active = value;
      if (!value) { stop(); if (!terminal) publish({ phase: 'paused' }); } else start();
    },
    retry() { if (active && !changedHost && !disposed) { terminal = false; stop(); start(); } },
    setZoomed(value: boolean) { if (zoomed === value) return; zoomed = value; const id = owner; if (id && current(id)) void options.call('remoteDesktop.view', { owner: id, zoomed: value }).catch(() => { if (current(id)) failClose(); }); },
    async send(input: RemoteDesktopInput): Promise<boolean> {
      const id = owner;
      if (!id || !current(id) || state.phase !== 'live' || !validRemoteDesktopInput(input)) return false;
      try { return (await options.call('remoteDesktop.input', { owner: id, input })) === true && current(id) && state.phase === 'live'; }
      catch { if (current(id)) failClose(); return false; }
    },
    async decoded(frame: RemoteDesktopFrame): Promise<void> {
      const key = `${frame.owner}:${frame.id}`;
      if (!current(frame.owner) || state.frame !== frame || acknowledged === key) return;
      acknowledged = key;
      try { await options.call('remoteDesktop.ack', { owner: frame.owner, frame: frame.id }); } catch { if (current(frame.owner)) failClose(); }
    },
    decodeFailed(frame: RemoteDesktopFrame) { if (current(frame.owner) && state.frame === frame) failClose(); },
    dispose() { if (disposed) return; disposed = true; active = false; unsubscribe(); stop(); },
  };
}

/** Double-buffers decoded desktop frames so the previous image stays visible while the next JPEG decodes. */
export function createRemoteDesktopFrameBuffer() {
  let state: RemoteDesktopFrameBufferState = { slots: [undefined, undefined] };
  const set = (next: RemoteDesktopFrameBufferState) => (state = next);
  return {
    get state() { return state; },
    push(frame?: RemoteDesktopFrame): RemoteDesktopFrameBufferState {
      if (!frame) return set({ slots: [undefined, undefined] });
      if ((state.loading !== undefined && state.slots[state.loading] === frame) || (state.visible !== undefined && state.slots[state.visible] === frame)) return state;
      const target: RemoteDesktopFrameSlot = state.visible === 0 ? 1 : 0, slots: [RemoteDesktopFrame | undefined, RemoteDesktopFrame | undefined] = [state.slots[0], state.slots[1]];
      slots[target] = frame;
      return set({ slots, visible: state.visible, loading: target });
    },
    loaded(slot: RemoteDesktopFrameSlot) { const f = state.loading === slot ? state.slots[slot] : undefined; if (f) set({ slots: slot === 0 ? [f, undefined] : [undefined, f], visible: slot }); return f; },
    failed(slot: RemoteDesktopFrameSlot) { const f = state.loading === slot ? state.slots[slot] : undefined; if (f) set({ slots: [undefined, undefined] }); return f; },
  };
}

const messageKeys = { unsupported: 'remoteDesktop.unsupported', helper_unavailable: 'remoteDesktop.unsupported', disabled: 'settings.remoteDesktop.disabled', permission_required: 'remoteDesktop.permissions', permission_denied: 'remoteDesktop.denied', runtime_changed: 'remoteDesktop.runtimeChanged' } as const;
export const remoteDesktopMessageKey = (code?: string) => (code && code in messageKeys ? messageKeys[code as keyof typeof messageKeys] : code ? 'remoteDesktop.failed' : 'remoteDesktop.connecting') as 'remoteDesktop.unsupported' | 'settings.remoteDesktop.disabled' | 'remoteDesktop.permissions' | 'remoteDesktop.denied' | 'remoteDesktop.runtimeChanged' | 'remoteDesktop.failed' | 'remoteDesktop.connecting';
