/** Native desktop bridge contract. Credentials, socket bytes and reconnects stay in Swift. */
import { record as object } from './model';
import type { RemoteDesktopDeviceKind, RemoteDesktopQuality } from './remote-desktop-surface';

export type RemoteDesktopCursorMode = 'host' | 'local';
export type RemoteDesktopCodec = 'h264' | 'hevc' | 'jpeg';
export type RemoteDesktopTransport = 'tunnel' | 'direct';
export type RemoteDesktopPlatform = 'macos' | 'windows';

export type RemoteDesktopViewportSpec = {
  width: number;
  height: number;
  scale: number;
};

export type RemoteDesktopInput =
  | { type: 'pointer'; action: 'down' | 'up' | 'move' | 'click' | 'right'; x: number; y: number; button?: 0 | 1 | 2; buttons?: number; modifiers?: number }
  | { type: 'scroll'; dx: number; dy: number; x?: number; y?: number; modifiers?: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'keyEvent'; action: 'down' | 'up'; code: string; modifiers?: number; repeat?: boolean }
  | { type: 'clipboard'; action: 'set' | 'get'; text?: string }
  | { type: 'release' };

export type RemoteDesktopFrame = { owner: string; id: number; source: string; width: number; height: number };
export type RemoteDesktopVideoFrame = {
  width: number;
  height: number;
  codec: RemoteDesktopCodec;
  fps?: number;
  rttMs?: number;
  bitrateKbps?: number;
  transport?: RemoteDesktopTransport;
  virtualDisplay?: boolean;
};
export type RemoteDesktopStats = {
  fps: number;
  rttMs?: number;
  bitrateKbps?: number;
  transport?: RemoteDesktopTransport;
  codec?: string;
  virtualDisplay?: boolean;
};
export type RemoteDesktopCaret = Readonly<{
  visible: boolean;
  x?: number;
  y?: number;
  height?: number;
}>;
export type RemoteDesktopFrameSlot = 0 | 1;
export type RemoteDesktopFrameBufferState = { slots: readonly [RemoteDesktopFrame | undefined, RemoteDesktopFrame | undefined]; visible?: RemoteDesktopFrameSlot; loading?: RemoteDesktopFrameSlot };
export type RemoteDesktopState = {
  phase: 'connecting' | 'live' | 'closed' | 'paused';
  code?: string;
  frame?: RemoteDesktopFrame;
  video?: RemoteDesktopVideoFrame;
  stats?: RemoteDesktopStats;
  caret?: RemoteDesktopCaret;
  codec?: RemoteDesktopCodec;
  transport?: RemoteDesktopTransport;
  platform?: RemoteDesktopPlatform;
  virtualDisplay?: boolean;
  width?: number;
  height?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  scaleFactor?: number;
};
export type RemoteDesktopCall = (name: string, body: Record<string, unknown>) => Promise<unknown>;

const unit = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1;
const bitmask = (v: unknown) => v === undefined || (Number.isInteger(v) && Number(v) >= 0 && Number(v) <= 31);
const textChunk = 1024;
const maxClipboardUtf8Bytes = 65_536;
const keys = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Delete', 'Home', 'End', 'PageUp', 'PageDown']);
const terminalCodes = new Set(['disabled', 'unsupported', 'helper_unavailable', 'authentication_required', 'permission_denied', 'runtime_changed', 'local_disconnected']);
const validCodecs = new Set<string>(['h264', 'hevc', 'jpeg']);

export const REMOTE_DESKTOP_W3C_KEY_CODES: ReadonlySet<string> = new Set([
  ...Array.from({ length: 26 }, (_, i) => `Key${String.fromCharCode(65 + i)}`),
  ...Array.from({ length: 10 }, (_, i) => `Digit${i}`),
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  'Enter', 'Escape', 'Backspace', 'Tab', 'Space',
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash',
  'Semicolon', 'Quote', 'Backquote', 'Comma', 'Period', 'Slash',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'Delete', 'Insert',
  'CapsLock', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  ...Array.from({ length: 10 }, (_, i) => `Numpad${i}`),
  'NumpadEnter', 'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal',
]);

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Same bounded input vocabulary as the authenticated Host's protocol.js, checked again by Swift. */
export const validRemoteDesktopInput = (input: RemoteDesktopInput): boolean =>
  input.type === 'release' ? true
    : input.type === 'pointer'
      ? ['down', 'up', 'move', 'click', 'right'].includes(input.action)
        && unit(input.x) && unit(input.y)
        && (input.button === undefined || input.button === 0 || input.button === 1 || input.button === 2)
        && bitmask(input.buttons)
        && bitmask(input.modifiers)
    : input.type === 'scroll'
      ? Number.isFinite(input.dx) && Number.isFinite(input.dy) && Math.abs(input.dx) <= 1000 && Math.abs(input.dy) <= 1000
        && (input.x === undefined || unit(input.x))
        && (input.y === undefined || unit(input.y))
        && bitmask(input.modifiers)
    : input.type === 'text' ? input.text.length > 0 && input.text.length <= textChunk
    : input.type === 'key' ? keys.has(input.key)
    : input.type === 'keyEvent'
      ? (input.action === 'down' || input.action === 'up')
        && REMOTE_DESKTOP_W3C_KEY_CODES.has(input.code)
        && bitmask(input.modifiers)
        && (input.repeat === undefined || typeof input.repeat === 'boolean')
    : input.type === 'clipboard'
      && (input.action === 'get' || (input.action === 'set' && typeof input.text === 'string' && utf8ByteLength(input.text) <= maxClipboardUtf8Bytes));

export function chunkRemoteDesktopText(value: string): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + textChunk, value.length);
    if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
    if (end <= start) end = Math.min(start + 1, value.length);
    chunks.push(value.slice(start, end));
    start = end;
  }
  return chunks;
}

/** The hidden native editor reports its entire value, including edits queued before a clear lands. */
export function createRemoteDesktopKeyboard(send: (input: RemoteDesktopInput) => void, clearPrefix: (units: number) => void) {
  let sentUnits = 0, composing = false, pending: string | undefined;
  const commit = (value: string) => {
    const previous = sentUnits;
    sentUnits = value.length;
    for (const chunk of chunkRemoteDesktopText(value.slice(previous))) {
      send({ type: 'text', text: chunk });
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

const positiveInt = (v: unknown, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max ? v : undefined;

const finiteNumber = (v: unknown, min = 0) =>
  typeof v === 'number' && Number.isFinite(v) && v >= min ? v : undefined;

const readStateMetadata = (e: Record<string, unknown>): Partial<RemoteDesktopState> => {
  const patch: Partial<RemoteDesktopState> = {};
  if (typeof e.codec === 'string' && validCodecs.has(e.codec)) patch.codec = e.codec as RemoteDesktopCodec;
  if (e.transport === 'tunnel' || e.transport === 'direct') patch.transport = e.transport;
  if (e.platform === 'macos' || e.platform === 'windows') patch.platform = e.platform;
  if (typeof e.virtualDisplay === 'boolean') patch.virtualDisplay = e.virtualDisplay;
  const width = positiveInt(e.width, 7680);
  const height = positiveInt(e.height, 4320);
  const logicalWidth = positiveInt(e.logicalWidth, 7680);
  const logicalHeight = positiveInt(e.logicalHeight, 4320);
  const scaleFactor = finiteNumber(e.scaleFactor, 0.5);
  if (width !== undefined) patch.width = width;
  if (height !== undefined) patch.height = height;
  if (logicalWidth !== undefined) patch.logicalWidth = logicalWidth;
  if (logicalHeight !== undefined) patch.logicalHeight = logicalHeight;
  if (scaleFactor !== undefined && scaleFactor <= 4) patch.scaleFactor = scaleFactor;
  return patch;
};

let nextOwner = 0;
/** Page-local owner fence; never opens a socket or retains an endpoint in QuickJS. */
export function createRemoteDesktopSession(options: {
  scopeKey: string;
  call: RemoteDesktopCall;
  subscribe: (listener: (event: unknown) => void) => () => void;
  changed: (state: RemoteDesktopState) => void;
  hostId?: string;
  swarmTarget?: Record<string, unknown>;
  viewport?: RemoteDesktopViewportSpec;
  deviceKind?: RemoteDesktopDeviceKind;
  cursorMode?: RemoteDesktopCursorMode;
  quality?: RemoteDesktopQuality;
  preferVideo?: boolean;
  onClipboard?: (text: string) => void;
  onOwnerChange?: (owner: string | undefined) => void;
}) {
  let owner: string | undefined, active = false, disposed = false, changedHost = false, terminal = false, zoomed = false, acknowledged: string | undefined;
  let currentHostId: string | undefined = options.hostId;
  let currentSwarmTarget: Record<string, unknown> | undefined = options.swarmTarget;
  let currentViewport: RemoteDesktopViewportSpec | undefined = options.viewport;
  let currentDeviceKind: RemoteDesktopDeviceKind | undefined = options.deviceKind;
  let currentCursorMode: RemoteDesktopCursorMode | undefined = options.cursorMode;
  let currentQuality: RemoteDesktopQuality | undefined = options.quality;
  let state: RemoteDesktopState = { phase: 'paused' };
  const publish = (v: RemoteDesktopState) => { state = v; options.changed(v); };
  const setOwner = (next: string | undefined) => {
    if (owner === next) return;
    owner = next;
    options.onOwnerChange?.(next);
  };
  const current = (id: string) => !disposed && active && owner === id && !changedHost;
  const failClose = () => { stop(); publish({ phase: 'closed', code: 'connection_failed' }); };
  const stop = () => {
    const prev = owner; setOwner(undefined);
    if (prev) void options.call('remoteDesktop.close', { owner: prev }).catch(() => {
      // Swift independently stops on background, Host invalidation and socket liveness failure.
      // A rejected close is observable; it must not report a successful closed session.
      if (!disposed && !owner && !changedHost) publish({ phase: 'closed', code: 'connection_failed' });
    });
  };
  const buildOpenPayload = (id: string): Record<string, unknown> => {
    const body: Record<string, unknown> = { owner: id, zoomed };
    if (currentHostId !== undefined) body.hostId = currentHostId;
    if (currentSwarmTarget !== undefined) body.swarmTarget = currentSwarmTarget;
    if (currentViewport !== undefined) body.viewport = currentViewport;
    if (currentDeviceKind !== undefined) body.deviceKind = currentDeviceKind;
    if (currentCursorMode !== undefined) body.cursorMode = currentCursorMode;
    if (currentQuality !== undefined) body.quality = currentQuality;
    if (options.preferVideo !== undefined) body.preferVideo = options.preferVideo;
    return body;
  };
  const start = () => {
    if (disposed || changedHost || terminal || !active || owner) return;
    const id = `desktop-${++nextOwner}`;
    setOwner(id);
    publish({ phase: 'connecting' });
    void options.call('remoteDesktop.open', buildOpenPayload(id)).catch(() => { if (current(id)) failClose(); });
  };
  const unsubscribe = options.subscribe(value => {
    const e = object(value); if (typeof e.owner !== 'string' || !current(e.owner)) return;
    if (e.type === 'frame') {
      if (!isValidFrame(e)) { failClose(); return; }
      if (!state.frame || Number(e.frame) > state.frame.id) publish({ ...state, frame: { owner: e.owner, id: Number(e.frame), source: e.source as string, width: Number(e.width), height: Number(e.height) } });
    } else if (e.type === 'videoFrame') {
      const width = positiveInt(e.width, 7680);
      const height = positiveInt(e.height, 4320);
      if (width === undefined || height === undefined || typeof e.codec !== 'string' || !validCodecs.has(e.codec)) return;
      const codec = e.codec as RemoteDesktopCodec;
      const fps = finiteNumber(e.fps);
      const rttMs = finiteNumber(e.rttMs);
      const bitrateKbps = finiteNumber(e.bitrateKbps);
      const transport = e.transport === 'tunnel' || e.transport === 'direct' ? e.transport : undefined;
      const virtualDisplay = typeof e.virtualDisplay === 'boolean' ? e.virtualDisplay : undefined;
      const video: RemoteDesktopVideoFrame = {
        width,
        height,
        codec,
        ...(fps !== undefined ? { fps } : {}),
        ...(rttMs !== undefined ? { rttMs } : {}),
        ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
        ...(transport !== undefined ? { transport } : {}),
        ...(virtualDisplay !== undefined ? { virtualDisplay } : {}),
      };
      const nextStats: RemoteDesktopStats | undefined = fps !== undefined || state.stats
        ? {
            fps: fps ?? state.stats?.fps ?? 0,
            ...(rttMs !== undefined ? { rttMs } : state.stats?.rttMs !== undefined ? { rttMs: state.stats.rttMs } : {}),
            ...(bitrateKbps !== undefined ? { bitrateKbps } : state.stats?.bitrateKbps !== undefined ? { bitrateKbps: state.stats.bitrateKbps } : {}),
            ...(transport !== undefined ? { transport } : state.stats?.transport !== undefined ? { transport: state.stats.transport } : {}),
            codec,
            ...(virtualDisplay !== undefined ? { virtualDisplay } : state.stats?.virtualDisplay !== undefined ? { virtualDisplay: state.stats.virtualDisplay } : {}),
          }
        : undefined;
      publish({
        ...state,
        video,
        codec,
        width,
        height,
        ...(transport !== undefined ? { transport } : {}),
        ...(virtualDisplay !== undefined ? { virtualDisplay } : {}),
        ...(nextStats !== undefined ? { stats: nextStats } : {}),
      });
    } else if (e.type === 'stats') {
      const fps = finiteNumber(e.fps);
      if (fps === undefined) return;
      const rttMs = finiteNumber(e.rttMs);
      const bitrateKbps = finiteNumber(e.bitrateKbps);
      const transport = e.transport === 'tunnel' || e.transport === 'direct' ? e.transport : undefined;
      const codec = typeof e.codec === 'string' && validCodecs.has(e.codec) ? e.codec as RemoteDesktopCodec : undefined;
      const virtualDisplay = typeof e.virtualDisplay === 'boolean' ? e.virtualDisplay : undefined;
      const stats: RemoteDesktopStats = {
        fps,
        ...(rttMs !== undefined ? { rttMs } : {}),
        ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
        ...(transport !== undefined ? { transport } : {}),
        ...(codec !== undefined ? { codec } : {}),
        ...(virtualDisplay !== undefined ? { virtualDisplay } : {}),
      };
      publish({
        ...state,
        stats,
        ...(transport !== undefined ? { transport } : {}),
        ...(codec !== undefined ? { codec } : {}),
        ...(virtualDisplay !== undefined ? { virtualDisplay } : {}),
      });
    } else if (e.type === 'caret') {
      const visible = e.visible === true;
      const x = finiteNumber(e.x);
      const y = finiteNumber(e.y);
      const height = finiteNumber(e.height);
      const caret: RemoteDesktopCaret = visible && x !== undefined && y !== undefined && unit(x) && unit(y)
        ? { visible: true, x, y, ...(height !== undefined && unit(height) ? { height } : {}) }
        : { visible: false };
      publish({ ...state, caret });
    } else if (e.type === 'clipboard') {
      if (typeof e.text === 'string') options.onClipboard?.(e.text);
    } else if (e.type === 'state' && ['connecting', 'live', 'closed', 'paused'].includes(String(e.phase))) {
      const phase = e.phase as RemoteDesktopState['phase'];
      if (phase === 'closed' && typeof e.code === 'string' && terminalCodes.has(e.code)) { terminal = true; if (e.code === 'runtime_changed') { changedHost = true; stop(); } }
      const meta = readStateMetadata(e);
      // Never keep a stale screen visible/interactive during reconnect, revocation or background.
      const preserved: Partial<RemoteDesktopState> = phase === 'live'
        ? {
            ...(state.frame !== undefined ? { frame: state.frame } : {}),
            ...(state.video !== undefined ? { video: state.video } : {}),
            ...(state.stats !== undefined ? { stats: state.stats } : {}),
            ...(state.caret !== undefined ? { caret: state.caret } : {}),
            ...(state.codec !== undefined ? { codec: state.codec } : {}),
            ...(state.transport !== undefined ? { transport: state.transport } : {}),
            ...(state.platform !== undefined ? { platform: state.platform } : {}),
            ...(state.virtualDisplay !== undefined ? { virtualDisplay: state.virtualDisplay } : {}),
            ...(state.width !== undefined ? { width: state.width } : {}),
            ...(state.height !== undefined ? { height: state.height } : {}),
            ...(state.logicalWidth !== undefined ? { logicalWidth: state.logicalWidth } : {}),
            ...(state.logicalHeight !== undefined ? { logicalHeight: state.logicalHeight } : {}),
            ...(state.scaleFactor !== undefined ? { scaleFactor: state.scaleFactor } : {}),
          }
        : {};
      publish({ phase, ...(typeof e.code === 'string' ? { code: e.code } : {}), ...preserved, ...meta });
    }
  });
  return {
    owner: () => owner,
    setActive(value: boolean, scopeKey = options.scopeKey) {
      if (disposed) return;
      if (scopeKey !== options.scopeKey) { changedHost = true; active = false; stop(); publish({ phase: 'closed', code: 'runtime_changed' }); return; }
      active = value;
      if (!value) { stop(); if (!terminal) publish({ phase: 'paused' }); } else start();
    },
    retry() { if (active && !changedHost && !disposed) { terminal = false; stop(); start(); } },
    selectTarget(next: { hostId?: string; swarmTarget?: Record<string, unknown> } | undefined) {
      if (disposed) return;
      currentHostId = next?.hostId;
      currentSwarmTarget = next?.swarmTarget;
      changedHost = false;
      terminal = false;
      acknowledged = undefined;
      stop();
      if (active) start();
      else publish({ phase: 'paused' });
    },
    setZoomed(value: boolean) { if (zoomed === value) return; zoomed = value; const id = owner; if (id && current(id)) void options.call('remoteDesktop.view', { owner: id, zoomed: value }).catch(() => { if (current(id)) failClose(); }); },
    async resize(viewport: { width: number; height: number; scale: number; deviceKind?: RemoteDesktopDeviceKind }): Promise<boolean> {
      const width = Math.max(200, Math.min(7680, Math.round(viewport.width)));
      const height = Math.max(200, Math.min(4320, Math.round(viewport.height)));
      const scale = Math.max(1, Math.min(4, Number.isFinite(viewport.scale) ? viewport.scale : 1));
      currentViewport = { width, height, scale };
      if (viewport.deviceKind) currentDeviceKind = viewport.deviceKind;
      const id = owner;
      if (!id || !current(id)) return false;
      try {
        await options.call('remoteDesktop.resize', {
          owner: id,
          width,
          height,
          scale,
          ...(viewport.deviceKind ? { deviceKind: viewport.deviceKind } : {}),
        });
        return current(id);
      } catch {
        return false;
      }
    },
    async setCursorMode(mode: RemoteDesktopCursorMode): Promise<boolean> {
      if (mode === currentCursorMode) return !!owner && current(owner);
      const previous = currentCursorMode;
      currentCursorMode = mode;
      const id = owner;
      if (!id || !current(id)) return false;
      try {
        await options.call('remoteDesktop.cursorMode', { owner: id, mode });
        return current(id);
      } catch {
        if (current(id) && currentCursorMode === mode) currentCursorMode = previous;
        return false;
      }
    },
    async setQuality(preset: RemoteDesktopQuality): Promise<boolean> {
      if (preset === currentQuality) return !!owner && current(owner);
      const previous = currentQuality;
      currentQuality = preset;
      const id = owner;
      if (!id || !current(id)) return false;
      try {
        await options.call('remoteDesktop.quality', { owner: id, preset });
        return current(id);
      } catch {
        if (current(id) && currentQuality === preset) currentQuality = previous;
        return false;
      }
    },
    async syncClipboard(action: 'set' | 'get' | 'sync', text?: string): Promise<boolean> {
      const id = owner;
      if (!id || !current(id) || state.phase !== 'live') return false;
      if (action === 'set' && (typeof text !== 'string' || utf8ByteLength(text) > maxClipboardUtf8Bytes)) return false;
      try {
        await options.call('remoteDesktop.clipboard', {
          owner: id,
          action,
          ...(action === 'set' ? { text } : {}),
        });
        return current(id);
      } catch {
        return false;
      }
    },
    async requestKeyframe(): Promise<boolean> {
      const id = owner;
      if (!id || !current(id)) return false;
      try {
        await options.call('remoteDesktop.keyframe', { owner: id });
        return current(id);
      } catch {
        return false;
      }
    },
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

const DESKTOP_MODIFIER_BIT_BY_CODE: Record<string, number> = {
  ShiftLeft: 1,
  ShiftRight: 1,
  ControlLeft: 2,
  ControlRight: 2,
  AltLeft: 4,
  AltRight: 4,
  MetaLeft: 8,
  MetaRight: 8,
};

/**
 * Tracks pressed remote desktop keys on the viewer side so focus changes
 * (for example Cmd+Tab back into the canvas) neither forward orphan key-ups
 * nor leave missed modifier releases stuck on the host.
 */
export function createDesktopKeyTracker() {
  const pressed = new Set<string>();
  const reconcileMask = (activeMask: number, targetBits: number): Extract<RemoteDesktopInput, { type: 'keyEvent' }>[] => {
    const out: Extract<RemoteDesktopInput, { type: 'keyEvent' }>[] = [];
    for (const held of [...pressed]) {
      const bit = DESKTOP_MODIFIER_BIT_BY_CODE[held];
      if (bit !== undefined && (bit & targetBits) !== 0 && (activeMask & bit) === 0) {
        pressed.delete(held);
        out.push({ type: 'keyEvent', action: 'up', code: held, modifiers: activeMask, repeat: false });
      }
    }
    return out;
  };
  return {
    transition(
      action: 'down' | 'up',
      code: string,
      modifiers: number,
      repeat = false,
    ): Extract<RemoteDesktopInput, { type: 'keyEvent' }>[] {
      if (action === 'up') {
        if (!pressed.has(code)) return [];
        pressed.delete(code);
        return [{ type: 'keyEvent', action: 'up', code, modifiers, repeat: false }];
      }
      const modBit = DESKTOP_MODIFIER_BIT_BY_CODE[code] ?? 0;
      if (modBit !== 0) {
        if (pressed.has(code)) return [];
        pressed.add(code);
        return [{ type: 'keyEvent', action: 'down', code, modifiers: modifiers | modBit, repeat: false }];
      }
      const out = reconcileMask(modifiers, 1 | 2 | 4 | 8);
      pressed.add(code);
      out.push({ type: 'keyEvent', action: 'down', code, modifiers, repeat });
      return out;
    },
    commitText(text: string): RemoteDesktopInput[] {
      if (!text) return [];
      // Text input only arrives without Cmd/Ctrl held; clear any stale shortcut modifiers first.
      const out: RemoteDesktopInput[] = reconcileMask(0, 2 | 8);
      if (text === ' ') {
        out.push(
          { type: 'keyEvent', action: 'down', code: 'Space', modifiers: 0, repeat: false },
          { type: 'keyEvent', action: 'up', code: 'Space', modifiers: 0, repeat: false },
        );
        return out;
      }
      for (const chunk of chunkRemoteDesktopText(text)) {
        out.push({ type: 'text', text: chunk });
      }
      return out;
    },
    reset() {
      pressed.clear();
    },
  };
}

export type DesktopImeAnchor = Readonly<{
  x: number;
  y: number;
  height?: number;
}>;

export type DesktopImeBox = Readonly<{
  left: number;
  top: number;
  fontSize: number;
  maxWidth: number;
}>;

/**
 * Computes the screen-aligned position of the PC IME anchor / preedit overlay
 * inside the aspect-fitted remote video rectangle so both the OS candidate
 * window (positioned at the focused view's top-left) and the marked text track
 * the remote insertion caret (falling back to the last click or bottom-center).
 */
export function computeDesktopImeBox(args: {
  stageWidth: number;
  stageHeight: number;
  remoteWidth: number;
  remoteHeight: number;
  caret?: DesktopImeAnchor;
  click?: DesktopImeAnchor;
}): DesktopImeBox {
  const sw = Math.max(1, args.stageWidth);
  const sh = Math.max(1, args.stageHeight);
  const rw = Math.max(1, args.remoteWidth);
  const rh = Math.max(1, args.remoteHeight);
  const ratio = Math.min(sw / rw, sh / rh);
  const fw = rw * ratio;
  const fh = rh * ratio;
  const fx = (sw - fw) / 2;
  const fy = (sh - fh) / 2;

  const anchor = args.caret ?? args.click;
  const fromCaret = args.caret !== undefined;
  let linePx = fromCaret && args.caret?.height ? args.caret.height * fh : 0;
  if (fromCaret && (linePx < 7 || linePx > 100)) linePx = 18;
  const fontSize = linePx > 0 ? Math.min(24, Math.max(13, Math.round(linePx * 0.78))) : 15;
  const boxHeight = Math.ceil(fontSize * 1.35) + 8;
  const maxWidth = Math.max(120, Math.floor(fw - 12));
  const minRightMargin = Math.min(160, maxWidth);

  let left: number;
  let top: number;
  if (anchor) {
    left = fx + anchor.x * fw;
    // Caret y is the baseline/bottom of the insertion line; align the overlay onto the line.
    const centerY = fy + anchor.y * fh - (fromCaret ? linePx / 2 : 0);
    top = centerY - boxHeight / 2;
  } else {
    left = fx + Math.max(12, (fw - Math.min(220, maxWidth)) / 2);
    top = fy + fh - boxHeight - 36;
  }
  left = Math.round(Math.max(fx + 6, Math.min(left, fx + fw - minRightMargin - 6)));
  top = Math.round(Math.max(fy + 4, Math.min(top, fy + fh - boxHeight - 4)));
  return { left, top, fontSize, maxWidth };
}

const messageKeys = { unsupported: 'remoteDesktop.unsupported', helper_unavailable: 'remoteDesktop.unsupported', disabled: 'settings.remoteDesktop.disabled', permission_required: 'remoteDesktop.permissions', permission_denied: 'remoteDesktop.denied', runtime_changed: 'remoteDesktop.runtimeChanged', local_disconnected: 'remoteDesktop.localDisconnected' } as const;
export const remoteDesktopMessageKey = (code?: string) => (code && code in messageKeys ? messageKeys[code as keyof typeof messageKeys] : code ? 'remoteDesktop.failed' : 'remoteDesktop.connecting') as 'remoteDesktop.unsupported' | 'settings.remoteDesktop.disabled' | 'remoteDesktop.permissions' | 'remoteDesktop.denied' | 'remoteDesktop.runtimeChanged' | 'remoteDesktop.failed' | 'remoteDesktop.connecting';
