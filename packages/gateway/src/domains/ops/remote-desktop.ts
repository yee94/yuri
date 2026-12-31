import { guard } from 'radashi';
import type { GatewayConfigData, RemoteDesktopAdapter, RemoteDesktopSession } from '../../core/config.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { json, route } from '../workspace/http.ts';
import { createVideoFlow, isDependentVideoStream } from './remote-desktop-video.ts';

export const REMOTE_DESKTOP_HTTP_PATH = '/api/remote-desktop';
export const REMOTE_DESKTOP_WS_PATH = '/api/remote-desktop/ws';

export const MAX_REMOTE_DESKTOP_SIGNAL_BYTES = 96 * 1024;
export const MAX_REMOTE_DESKTOP_FRAME_BYTES = 1024 * 1024;
export const MAX_REMOTE_DESKTOP_TEXT_UTF16 = 1024;
export const MAX_REMOTE_DESKTOP_CLIPBOARD_BYTES = 65_536;
export const MAX_REMOTE_DESKTOP_SDP_BYTES = 65_536;
export const MAX_REMOTE_DESKTOP_ICE_CANDIDATES = 128;
export const REMOTE_DESKTOP_IDLE_TIMEOUT_MS = 30_000;
export const REMOTE_DESKTOP_INPUT_WINDOW_MS = 1_000;
export const REMOTE_DESKTOP_MAX_INPUTS_PER_WINDOW = 256;

const POINTER_ACTIONS = new Set(['move', 'down', 'up', 'click', 'right']);
const NAVIGATION_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);
const REMOTE_DESKTOP_CODECS = new Set(['h264', 'hevc', 'jpeg']);
const REMOTE_DESKTOP_DEVICE_KINDS = new Set(['desktop', 'tablet', 'phone']);
const REMOTE_DESKTOP_CLIENT_PLATFORMS = new Set(['macos', 'windows', 'ios', 'android', 'web']);
const REMOTE_DESKTOP_CURSOR_MODES = new Set(['host', 'local']);
const REMOTE_DESKTOP_QUALITY_PRESETS = new Set(['auto', 'high', 'saver']);
const KEY_EVENT_ACTIONS = new Set(['down', 'up']);
const CLIPBOARD_ACTIONS = new Set(['set', 'get', 'chunk']);
const W3C_KEY_CODES = new Set([
  'KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG', 'KeyH', 'KeyI', 'KeyJ',
  'KeyK', 'KeyL', 'KeyM', 'KeyN', 'KeyO', 'KeyP', 'KeyQ', 'KeyR', 'KeyS', 'KeyT',
  'KeyU', 'KeyV', 'KeyW', 'KeyX', 'KeyY', 'KeyZ',
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'Enter', 'Escape', 'Backspace', 'Tab', 'Space',
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Backquote',
  'Comma', 'Period', 'Slash',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Delete', 'Insert',
  'CapsLock', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  'Numpad0', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
  'NumpadEnter', 'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal',
]);

export type RemoteDesktopCodec = 'h264' | 'hevc' | 'jpeg';
export type RemoteDesktopDeviceKind = 'desktop' | 'tablet' | 'phone';
export type RemoteDesktopClientPlatform = 'macos' | 'windows' | 'ios' | 'android' | 'web';
export type RemoteDesktopCursorMode = 'host' | 'local';
export type RemoteDesktopQualityPreset = 'auto' | 'high' | 'saver';

export type RemoteDesktopClientMessage =
  | { type: 'ping'; ts?: number }
  | { type: 'fallback' }
  | { type: 'ack' }
  | { type: 'view'; zoomed: boolean }
  | { type: 'answer'; sdp: string }
  | { type: 'ice'; candidate: Record<string, unknown> }
  | {
      type: 'pointer';
      action: 'move' | 'down' | 'up' | 'click' | 'right';
      x: number;
      y: number;
      button?: 0 | 1 | 2;
      buttons?: number;
      modifiers?: number;
    }
  | { type: 'scroll'; dx: number; dy: number; x?: number; y?: number; modifiers?: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'release' }
  | {
      type: 'hello';
      protocolVersion: 2;
      codecs: RemoteDesktopCodec[];
      viewport: { width: number; height: number; scale: number };
      deviceKind: RemoteDesktopDeviceKind;
      clientPlatform?: RemoteDesktopClientPlatform;
      cursorMode?: RemoteDesktopCursorMode;
      quality?: RemoteDesktopQualityPreset;
      virtualDisplay: boolean;
    }
  | {
      type: 'resize';
      width: number;
      height: number;
      scale: number;
      deviceKind?: RemoteDesktopDeviceKind;
    }
  | { type: 'cursorMode'; mode: RemoteDesktopCursorMode }
  | { type: 'quality'; preset: RemoteDesktopQualityPreset }
  | { type: 'keyframe'; congested?: boolean }
  | { type: 'videoAck'; seq: number }
  | { type: 'keyEvent'; action: 'down' | 'up'; code: string; modifiers?: number; repeat?: boolean; copyId?: number }
  | { type: 'clipboard'; action: 'chunk'; id: number; offset: number; total: number; png: boolean; paste: number; data: string }
  | { type: 'clipboard'; action: 'set'; text: string }
  | { type: 'clipboard'; action: 'get'; id?: number };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function numberInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function integerInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/**
 * Validates and projects an incoming client JSON signal into a canonical command.
 * Returns null if the message violates size, type, range, or key-allowlist bounds.
 */
export function parseRemoteDesktopClientMessage(raw: string): RemoteDesktopClientMessage | null {
  if (Buffer.byteLength(raw, 'utf8') > MAX_REMOTE_DESKTOP_SIGNAL_BYTES) return null;
  const parsed: unknown = guard(() => JSON.parse(raw));
  if (parsed === undefined) return null;
  if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') return null;

  switch (parsed.type) {
    case 'ping': {
      if (parsed.ts === undefined) return { type: 'ping' };
      const ts = finiteNumber(parsed.ts);
      if (ts === null) return null;
      return { type: 'ping', ts };
    }
    case 'fallback':
      return { type: 'fallback' };
    case 'ack':
      return { type: 'ack' };
    case 'release':
      return { type: 'release' };
    case 'keyframe': {
      if (parsed.congested === undefined) return { type: 'keyframe' };
      if (typeof parsed.congested !== 'boolean') return null;
      return parsed.congested ? { type: 'keyframe', congested: true } : { type: 'keyframe' };
    }
    case 'videoAck': {
      const seq = integerInRange(parsed.seq, 1, 0xffff_ffff);
      if (seq === null) return null;
      return { type: 'videoAck', seq };
    }
    case 'view': {
      if (typeof parsed.zoomed !== 'boolean') return null;
      return { type: 'view', zoomed: parsed.zoomed };
    }
    case 'answer': {
      if (typeof parsed.sdp !== 'string' || !parsed.sdp || parsed.sdp.length > MAX_REMOTE_DESKTOP_SDP_BYTES) {
        return null;
      }
      return { type: 'answer', sdp: parsed.sdp };
    }
    case 'ice': {
      if (!isPlainRecord(parsed.candidate)) return null;
      return { type: 'ice', candidate: parsed.candidate };
    }
    case 'hello': {
      if (parsed.protocolVersion !== 2) return null;
      if (!Array.isArray(parsed.codecs) || parsed.codecs.length === 0 || parsed.codecs.length > 16) return null;
      const codecs: RemoteDesktopCodec[] = [];
      const seenCodecs = new Set<string>();
      for (const codec of parsed.codecs) {
        if (typeof codec !== 'string' || !REMOTE_DESKTOP_CODECS.has(codec)) return null;
        if (!seenCodecs.has(codec)) {
          seenCodecs.add(codec);
          codecs.push(codec as RemoteDesktopCodec);
        }
      }
      if (!isPlainRecord(parsed.viewport)) return null;
      const width = numberInRange(parsed.viewport.width, 200, 7680);
      const height = numberInRange(parsed.viewport.height, 200, 4320);
      const scale = numberInRange(parsed.viewport.scale, 1, 4);
      if (width === null || height === null || scale === null) return null;
      const deviceKind = parsed.deviceKind;
      if (typeof deviceKind !== 'string' || !REMOTE_DESKTOP_DEVICE_KINDS.has(deviceKind)) return null;
      const msg: Extract<RemoteDesktopClientMessage, { type: 'hello' }> = {
        type: 'hello',
        protocolVersion: 2,
        codecs,
        viewport: { width, height, scale },
        deviceKind: deviceKind as RemoteDesktopDeviceKind,
        virtualDisplay: true,
      };
      if (parsed.clientPlatform !== undefined) {
        if (typeof parsed.clientPlatform !== 'string' || !REMOTE_DESKTOP_CLIENT_PLATFORMS.has(parsed.clientPlatform)) {
          return null;
        }
        msg.clientPlatform = parsed.clientPlatform as RemoteDesktopClientPlatform;
      }
      if (parsed.cursorMode !== undefined) {
        if (typeof parsed.cursorMode !== 'string' || !REMOTE_DESKTOP_CURSOR_MODES.has(parsed.cursorMode)) {
          return null;
        }
        msg.cursorMode = parsed.cursorMode as RemoteDesktopCursorMode;
      }
      if (parsed.quality !== undefined) {
        if (typeof parsed.quality !== 'string' || !REMOTE_DESKTOP_QUALITY_PRESETS.has(parsed.quality)) {
          return null;
        }
        msg.quality = parsed.quality as RemoteDesktopQualityPreset;
      }
      if (parsed.virtualDisplay !== undefined) {
        if (typeof parsed.virtualDisplay !== 'boolean') return null;
        msg.virtualDisplay = parsed.virtualDisplay;
      }
      return msg;
    }
    case 'resize': {
      const width = numberInRange(parsed.width, 200, 7680);
      const height = numberInRange(parsed.height, 200, 4320);
      const scale = numberInRange(parsed.scale, 1, 4);
      if (width === null || height === null || scale === null) return null;
      const msg: Extract<RemoteDesktopClientMessage, { type: 'resize' }> = {
        type: 'resize',
        width,
        height,
        scale,
      };
      if (parsed.deviceKind !== undefined) {
        if (typeof parsed.deviceKind !== 'string' || !REMOTE_DESKTOP_DEVICE_KINDS.has(parsed.deviceKind)) {
          return null;
        }
        msg.deviceKind = parsed.deviceKind as RemoteDesktopDeviceKind;
      }
      return msg;
    }
    case 'cursorMode': {
      if (typeof parsed.mode !== 'string' || !REMOTE_DESKTOP_CURSOR_MODES.has(parsed.mode)) return null;
      return { type: 'cursorMode', mode: parsed.mode as RemoteDesktopCursorMode };
    }
    case 'quality': {
      if (typeof parsed.preset !== 'string' || !REMOTE_DESKTOP_QUALITY_PRESETS.has(parsed.preset)) return null;
      return { type: 'quality', preset: parsed.preset as RemoteDesktopQualityPreset };
    }
    case 'pointer': {
      const action = parsed.action;
      const x = numberInRange(parsed.x, 0, 1);
      const y = numberInRange(parsed.y, 0, 1);
      if (typeof action !== 'string' || !POINTER_ACTIONS.has(action)) return null;
      if (x === null || y === null) return null;
      const msg: Extract<RemoteDesktopClientMessage, { type: 'pointer' }> = {
        type: 'pointer',
        action: action as 'move' | 'down' | 'up' | 'click' | 'right',
        x,
        y,
      };
      if (parsed.button !== undefined) {
        const button = integerInRange(parsed.button, 0, 2);
        if (button === null) return null;
        msg.button = button as 0 | 1 | 2;
      }
      if (parsed.buttons !== undefined) {
        const buttons = integerInRange(parsed.buttons, 0, 31);
        if (buttons === null) return null;
        msg.buttons = buttons;
      }
      if (parsed.modifiers !== undefined) {
        const modifiers = integerInRange(parsed.modifiers, 0, 31);
        if (modifiers === null) return null;
        msg.modifiers = modifiers;
      }
      return msg;
    }
    case 'scroll': {
      const dx = finiteNumber(parsed.dx);
      const dy = finiteNumber(parsed.dy);
      if (dx === null || dy === null) return null;
      const msg: Extract<RemoteDesktopClientMessage, { type: 'scroll' }> = {
        type: 'scroll',
        dx: clamp(dx, -1000, 1000),
        dy: clamp(dy, -1000, 1000),
      };
      if (parsed.x !== undefined) {
        const x = numberInRange(parsed.x, 0, 1);
        if (x === null) return null;
        msg.x = x;
      }
      if (parsed.y !== undefined) {
        const y = numberInRange(parsed.y, 0, 1);
        if (y === null) return null;
        msg.y = y;
      }
      if (parsed.modifiers !== undefined) {
        const modifiers = integerInRange(parsed.modifiers, 0, 31);
        if (modifiers === null) return null;
        msg.modifiers = modifiers;
      }
      return msg;
    }
    case 'text': {
      if (typeof parsed.text !== 'string' || parsed.text.length === 0 || parsed.text.length > MAX_REMOTE_DESKTOP_TEXT_UTF16) {
        return null;
      }
      return { type: 'text', text: parsed.text };
    }
    case 'key': {
      if (typeof parsed.key !== 'string' || !NAVIGATION_KEYS.has(parsed.key)) return null;
      return { type: 'key', key: parsed.key };
    }
    case 'keyEvent': {
      if (typeof parsed.action !== 'string' || !KEY_EVENT_ACTIONS.has(parsed.action)) return null;
      if (typeof parsed.code !== 'string' || !W3C_KEY_CODES.has(parsed.code)) return null;
      const msg: Extract<RemoteDesktopClientMessage, { type: 'keyEvent' }> = {
        type: 'keyEvent',
        action: parsed.action as 'down' | 'up',
        code: parsed.code,
      };
      if (parsed.modifiers !== undefined) {
        const modifiers = integerInRange(parsed.modifiers, 0, 31);
        if (modifiers === null) return null;
        msg.modifiers = modifiers;
      }
      if (parsed.repeat !== undefined) {
        if (typeof parsed.repeat !== 'boolean') return null;
        msg.repeat = parsed.repeat;
      }
      if (parsed.copyId !== undefined) {
        const id = integerInRange(parsed.copyId, 1, Number.MAX_SAFE_INTEGER);
        if (id === null || msg.action !== 'down' || !['KeyC', 'KeyX'].includes(msg.code)) return null;
        msg.copyId = id;
      }
      return msg;
    }
    case 'clipboard': {
      if (typeof parsed.action !== 'string' || !CLIPBOARD_ACTIONS.has(parsed.action)) return null;
      if (parsed.action === 'chunk') {
        const { png, data } = parsed;
        const id = integerInRange(parsed.id, 1, Number.MAX_SAFE_INTEGER);
        const total = integerInRange(parsed.total, 1, png ? 8 * 1024 * 1024 : MAX_REMOTE_DESKTOP_CLIPBOARD_BYTES);
        const paste = integerInRange(parsed.paste, 0, 9);
        if (id === null || total === null || paste === null || ![0, 2, 3, 8, 9].includes(paste)) return null;
        const offset = integerInRange(parsed.offset, 0, total - 1);
        const chunk = 48 * 1024;
        if (offset === null || offset % chunk || typeof png !== 'boolean' || typeof data !== 'string' ||
          data.length !== Math.ceil(Math.min(chunk, total - offset) / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
        return { type: 'clipboard', action: 'chunk', id, total, offset, png, paste, data };
      }
      if (parsed.action === 'set') {
        if (typeof parsed.text !== 'string' || Buffer.byteLength(parsed.text, 'utf8') > MAX_REMOTE_DESKTOP_CLIPBOARD_BYTES) {
          return null;
        }
        return { type: 'clipboard', action: 'set', text: parsed.text };
      }
      if (parsed.text !== undefined) {
        if (typeof parsed.text !== 'string' || Buffer.byteLength(parsed.text, 'utf8') > MAX_REMOTE_DESKTOP_CLIPBOARD_BYTES) {
          return null;
        }
      }
      if (parsed.id === undefined) return { type: 'clipboard', action: 'get' };
      const id = integerInRange(parsed.id, 1, Number.MAX_SAFE_INTEGER);
      return id === null ? null : { type: 'clipboard', action: 'get', id };
    }
    default:
      return null;
  }
}

/**
 * Remote desktop never grants a loopback or unauthenticated trust bypass.
 * Only a paired/bearer client or a password-authenticated owner session may connect.
 */
export function isAuthorizedRemoteDesktopAuth(auth: RouteContext['auth'] | undefined): boolean {
  if (!auth?.authenticated) return false;
  if (auth.method === 'pairing' || auth.method === 'bearer' || auth.method === 'cookie') {
    return true;
  }
  if (auth.method === 'url-token') {
    if (typeof auth.clientId === 'string' && auth.clientId.length > 0) return true;
    // Password-authenticated owner sessions mint a non-'local' JWT sessionToken.
    const sessionToken = (auth as { sessionToken?: unknown }).sessionToken;
    return typeof sessionToken === 'string' && sessionToken.length > 0 && sessionToken !== 'local';
  }
  return false;
}

function isInputMessage(msg: RemoteDesktopClientMessage): boolean {
  return (
    msg.type === 'pointer' ||
    msg.type === 'scroll' ||
    msg.type === 'text' ||
    msg.type === 'key' ||
    msg.type === 'keyEvent' ||
    msg.type === 'release'
  );
}

export interface RemoteDesktopCapability {
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly platform?: string;
  readonly protocolVersion?: number;
  readonly codecs?: readonly string[];
  readonly virtualDisplay?: boolean;
}

export interface RemoteDesktopTransport {
  send(data: string | Uint8Array): void | number | boolean;
  close(code?: number, reason?: string): void;
  getBufferedAmount?: () => number;
}

export interface OpenRemoteDesktopSessionOptions {
  readonly clientId?: string;
  readonly ownerKey?: string;
  readonly signal?: AbortSignal;
  readonly allowClipboard?: () => boolean;
  readonly onClosed?: (code?: string) => void;
}

export type RemoteDesktopHandleResult =
  | { readonly ok: true; readonly pong?: { readonly type: 'pong'; readonly ts?: number }; readonly dropped?: 'rate_limited' }
  | { readonly ok: false; readonly code: 'closed' | 'invalid_message' | 'clipboard_denied' };

export interface RemoteDesktopSessionHandle {
  handleMessage(rawOrMsg: string | RemoteDesktopClientMessage): RemoteDesktopHandleResult;
  releaseHeldInputs(): void;
  rebindTransport(next: RemoteDesktopTransport, options?: { readonly requestKeyframe?: boolean }): boolean;
  detachTransport(): void;
  touch(): void;
  close(errorCode?: string, wsCode?: number): void;
  readonly closed: boolean;
  readonly ownerKey?: string;
}

export type OpenRemoteDesktopSessionResult =
  | { readonly ok: true; readonly session: RemoteDesktopSessionHandle }
  | { readonly ok: false; readonly code: 'unsupported' | 'disabled' | 'occupied' };

interface ActiveRemoteDesktopConnection {
  transport: RemoteDesktopTransport | null;
  readonly clientId?: string;
  readonly ownerKey?: string;
  readonly allowClipboard: () => boolean;
  readonly onClosed?: (code?: string) => void;
  readonly abort: AbortController;
  readonly externalSignal?: AbortSignal;
  onExternalAbort?: () => void;
  session: RemoteDesktopSession | null;
  pending: RemoteDesktopClientMessage[];
  queue: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  iceCount: number;
  inputWindowStart: number;
  inputWindowCount: number;
  readonly heldKeys: Set<string>;
  pointerHeld: boolean;
  closed: boolean;
  closeWith: (code?: string, wsCode?: number) => void;
}

export interface RemoteDesktopServiceDeps {
  readonly config: Pick<GatewayConfigData, 'remoteDesktopAdapter'>;
  readonly idleTimeoutMs?: number;
}

export function createRemoteDesktopService(deps: RemoteDesktopServiceDeps) {
  const idleTimeoutMs = deps.idleTimeoutMs ?? REMOTE_DESKTOP_IDLE_TIMEOUT_MS;
  let active: ActiveRemoteDesktopConnection | null = null;

  const getAdapter = (): RemoteDesktopAdapter | undefined => deps.config.remoteDesktopAdapter;

  const getCapability = (): RemoteDesktopCapability => {
    const adapter = getAdapter();
    const supported = Boolean(adapter?.supported);
    const enabled = Boolean(supported && adapter?.enabled);
    const codecs = Array.isArray(adapter?.codecs)
      ? adapter.codecs.filter((c): c is string => typeof c === 'string' && c.length > 0)
      : undefined;
    return {
      supported,
      enabled,
      ...(typeof adapter?.platform === 'string' && adapter.platform ? { platform: adapter.platform } : {}),
      ...(typeof adapter?.protocolVersion === 'number' && Number.isFinite(adapter.protocolVersion)
        ? { protocolVersion: adapter.protocolVersion }
        : {}),
      ...(codecs !== undefined ? { codecs } : {}),
      ...(typeof adapter?.virtualDisplay === 'boolean' ? { virtualDisplay: adapter.virtualDisplay } : {}),
    };
  };

  const sendErrorAndClose = (transport: RemoteDesktopTransport | null, code: string, wsCode = 1008) => {
    if (!transport) return;
    try {
      transport.send(JSON.stringify({ type: 'error', code }));
    } catch {
      // Ignore broken socket
    }
    try {
      transport.close(wsCode, code);
    } catch {
      // Ignore already closed socket
    }
  };

  const cleanupConnection = (conn: ActiveRemoteDesktopConnection, errorCode?: string, wsCode = 1000) => {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.externalSignal && conn.onExternalAbort) {
      conn.externalSignal.removeEventListener('abort', conn.onExternalAbort);
    }
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = null;
    }
    conn.pending = [];
    if (active === conn) {
      active = null;
    }
    const hadHeldInputs = conn.heldKeys.size > 0 || conn.pointerHeld;
    conn.heldKeys.clear();
    conn.pointerHeld = false;
    const session = conn.session;
    conn.session = null;
    if (session) {
      if (hadHeldInputs) {
        try {
          void session.handle({ type: 'release' });
        } catch {
          // Ignore release errors during teardown
        }
      }
      try {
        session.close();
      } catch {
        // Ignore teardown errors
      }
    }
    try {
      conn.abort.abort();
    } catch {
      // Ignore abort errors
    }
    const transport = conn.transport;
    conn.transport = null;
    if (errorCode) {
      sendErrorAndClose(transport, errorCode, wsCode);
    } else if (transport) {
      try {
        transport.close(wsCode);
      } catch {
        // Ignore already closed socket
      }
    }
    try {
      conn.onClosed?.(errorCode);
    } catch {
      // Ignore observer callback errors
    }
  };

  const rearmIdleTimer = (conn: ActiveRemoteDesktopConnection) => {
    if (conn.closed || idleTimeoutMs <= 0) return;
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    conn.idleTimer = setTimeout(() => {
      cleanupConnection(conn, 'connection_failed', 1001);
    }, idleTimeoutMs);
    conn.idleTimer.unref?.();
  };

  const forwardMessage = (conn: ActiveRemoteDesktopConnection, msg: RemoteDesktopClientMessage) => {
    conn.queue = conn.queue.then(async () => {
      if (conn.closed || !conn.session) return;
      try {
        await conn.session.handle(msg);
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === 'string'
          ? String((err as { code: string }).code)
          : 'desktop_failed';
        cleanupConnection(conn, code, 1011);
      }
    });
  };

  const releaseHeldInputsOn = (conn: ActiveRemoteDesktopConnection) => {
    if (conn.closed) return;
    if (conn.heldKeys.size === 0 && !conn.pointerHeld) return;
    conn.heldKeys.clear();
    conn.pointerHeld = false;
    const releaseMsg: RemoteDesktopClientMessage = { type: 'release' };
    if (conn.session) {
      forwardMessage(conn, releaseMsg);
    } else if (conn.pending.length < 32) {
      conn.pending.push(releaseMsg);
    }
  };

  function openSession(
    transport: RemoteDesktopTransport,
    options: OpenRemoteDesktopSessionOptions = {},
  ): OpenRemoteDesktopSessionResult {
    const adapter = getAdapter();
    if (!adapter?.supported) {
      return { ok: false, code: 'unsupported' };
    }
    if (!adapter.enabled) {
      return { ok: false, code: 'disabled' };
    }
    if (active && !active.closed) {
      return { ok: false, code: 'occupied' };
    }

    const abort = new AbortController();
    const allowClipboard = options.allowClipboard ?? (() => true);
    const conn: ActiveRemoteDesktopConnection = {
      transport,
      clientId: options.clientId,
      ownerKey: options.ownerKey,
      allowClipboard,
      onClosed: options.onClosed,
      abort,
      externalSignal: options.signal,
      onExternalAbort: undefined,
      session: null,
      pending: [],
      queue: Promise.resolve(),
      idleTimer: null,
      iceCount: 0,
      inputWindowStart: Date.now(),
      inputWindowCount: 0,
      heldKeys: new Set(),
      pointerHeld: false,
      closed: false,
      closeWith: (code, wsCode) => cleanupConnection(conn, code, wsCode),
    };
    const onExternalAbort = () => {
      cleanupConnection(conn, 'authentication_required', 4001);
    };
    if (options.signal) {
      conn.onExternalAbort = onExternalAbort;
    }
    active = conn;
    if (options.signal) {
      if (options.signal.aborted) {
        cleanupConnection(conn, 'authentication_required', 4001);
        return {
          ok: true,
          session: {
            handleMessage: () => ({ ok: false, code: 'closed' }),
            releaseHeldInputs: () => {},
            rebindTransport: () => false,
            detachTransport: () => {},
            touch: () => {},
            close: () => {},
            get closed() {
              return true;
            },
            ownerKey: conn.ownerKey,
          },
        };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    rearmIdleTimer(conn);

    const flow = createVideoFlow(() => conn.transport?.getBufferedAmount?.() ?? 0, () => {
      if (conn.closed || !conn.transport) return;
      if (conn.session) forwardMessage(conn, { type: 'keyframe', congested: true });
      else conn.pending.push({ type: 'keyframe', congested: true });
    });
    abort.signal.addEventListener('abort', flow.cancel, { once: true });

    const sendToClient = (payload: Record<string, unknown> | Uint8Array | ArrayBuffer): boolean => {
      if (conn.closed) return false;
      if (payload instanceof Uint8Array || payload instanceof ArrayBuffer) {
        const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_REMOTE_DESKTOP_FRAME_BYTES) {
          return false;
        }
        const video = isDependentVideoStream(bytes);
        if (!conn.transport) {
          if (video) flow.recover();
          return false;
        }
        if (video && flow.admit(bytes) === undefined) return false;
        const sent = guard(() => conn.transport!.send(bytes) !== false) ?? false;
        if (video && !sent) flow.recover();
        return sent;
      }
      if (!isPlainRecord(payload)) return false;
      let outgoing: Record<string, unknown> = payload;
      if (outgoing.type === 'clipboard' && !conn.allowClipboard()) {
        return false;
      }
      if (outgoing.type === 'ready' && !conn.allowClipboard()) {
        outgoing = { ...outgoing, clipboardChunks: false };
      }
      if (!conn.transport) return false;
      return guard(() => {
        const serialized = JSON.stringify(outgoing);
        if (Buffer.byteLength(serialized, 'utf8') > MAX_REMOTE_DESKTOP_SIGNAL_BYTES) return false;
        return conn.transport!.send(serialized) !== false;
      }) ?? false;
    };

    const onEnded = (code?: string) => {
      cleanupConnection(conn, typeof code === 'string' && code ? code : 'desktop_ended', 1011);
    };

    void Promise.resolve()
      .then(() =>
        adapter.start({
          send: sendToClient,
          onEnded,
          signal: abort.signal,
          zoomQuality: true,
        }),
      )
      .then((session) => {
        if (conn.closed || active !== conn) {
          try {
            session.close();
          } catch {
            // Ignore late close error
          }
          return;
        }
        conn.session = session;
        const queued = conn.pending;
        conn.pending = [];
        for (const msg of queued) {
          forwardMessage(conn, msg);
        }
      })
      .catch((err: unknown) => {
        const code = typeof (err as { code?: unknown })?.code === 'string'
          ? String((err as { code: string }).code)
          : 'desktop_failed';
        cleanupConnection(conn, code, 1011);
      });

    const handleMessage = (rawOrMsg: string | RemoteDesktopClientMessage): RemoteDesktopHandleResult => {
      if (conn.closed) return { ok: false, code: 'closed' };
      rearmIdleTimer(conn);

      const raw = typeof rawOrMsg === 'string' ? rawOrMsg : guard(() => JSON.stringify(rawOrMsg));
      if (typeof raw !== 'string') {
        return { ok: false, code: 'invalid_message' };
      }
      let msg = parseRemoteDesktopClientMessage(raw);
      if (!msg) {
        return { ok: false, code: 'invalid_message' };
      }

      if (msg.type === 'ping') {
        const pong: { readonly type: 'pong'; readonly ts?: number } =
          msg.ts !== undefined ? { type: 'pong', ts: msg.ts } : { type: 'pong' };
        if (conn.transport) {
          try {
            conn.transport.send(JSON.stringify(pong));
          } catch {
            cleanupConnection(conn, 'connection_failed', 1011);
            return { ok: false, code: 'closed' };
          }
        }
        return { ok: true, pong };
      }

      if (msg.type === 'clipboard' && !conn.allowClipboard()) {
        return { ok: false, code: 'clipboard_denied' };
      }

      if (msg.type === 'keyEvent' && msg.copyId !== undefined && !conn.allowClipboard()) {
        const { copyId: _stripped, ...withoutCopyId } = msg;
        msg = withoutCopyId;
      }

      if (msg.type === 'ice') {
        conn.iceCount += 1;
        if (conn.iceCount > MAX_REMOTE_DESKTOP_ICE_CANDIDATES) {
          cleanupConnection(conn, 'invalid_message', 1008);
          return { ok: false, code: 'invalid_message' };
        }
      }

      if (isInputMessage(msg)) {
        const now = Date.now();
        if (now - conn.inputWindowStart >= REMOTE_DESKTOP_INPUT_WINDOW_MS) {
          conn.inputWindowStart = now;
          conn.inputWindowCount = 0;
        }
        conn.inputWindowCount += 1;
        if (conn.inputWindowCount > REMOTE_DESKTOP_MAX_INPUTS_PER_WINDOW) {
          // Drop excess input bursts instead of disconnecting a fast gesture stream.
          return { ok: true, dropped: 'rate_limited' };
        }
      }

      if (msg.type === 'keyEvent') {
        if (msg.action === 'down') conn.heldKeys.add(msg.code);
        else conn.heldKeys.delete(msg.code);
      } else if (msg.type === 'pointer') {
        if (msg.action === 'down') conn.pointerHeld = true;
        else if (msg.action === 'up') conn.pointerHeld = false;
      } else if (msg.type === 'release') {
        conn.heldKeys.clear();
        conn.pointerHeld = false;
      }

      if (!conn.session) {
        if (conn.pending.length >= 32) {
          cleanupConnection(conn, 'invalid_message', 1008);
          return { ok: false, code: 'invalid_message' };
        }
        conn.pending.push(msg);
        return { ok: true };
      }

      forwardMessage(conn, msg);
      return { ok: true };
    };

    const sessionHandle: RemoteDesktopSessionHandle = {
      handleMessage,
      releaseHeldInputs() {
        releaseHeldInputsOn(conn);
      },
      rebindTransport(next, opts) {
        if (conn.closed) return false;
        conn.transport = next;
        rearmIdleTimer(conn);
        flow.cancel();
        if (opts?.requestKeyframe !== false) {
          const kf: RemoteDesktopClientMessage = { type: 'keyframe' };
          if (conn.session) forwardMessage(conn, kf);
          else if (conn.pending.length < 32) conn.pending.push(kf);
        }
        return true;
      },
      detachTransport() {
        if (conn.closed) return;
        releaseHeldInputsOn(conn);
        conn.transport = null;
        flow.recover();
      },
      touch() {
        rearmIdleTimer(conn);
      },
      close(errorCode, wsCode) {
        cleanupConnection(conn, errorCode, wsCode);
      },
      get closed() {
        return conn.closed;
      },
      ownerKey: conn.ownerKey,
    };

    return { ok: true, session: sessionHandle };
  }

  function register(router: GatewayRouter) {
    router.get(
      REMOTE_DESKTOP_HTTP_PATH,
      route(() => json(getCapability(), 200, { 'Cache-Control': 'no-store' })),
    );

    router.ws(REMOTE_DESKTOP_WS_PATH, {
      open(ws, ctx) {
        if (!isAuthorizedRemoteDesktopAuth(ctx.auth)) {
          sendErrorAndClose(ws, 'authentication_required', 4001);
          return;
        }
        const opened = openSession(ws, { clientId: ctx.auth?.clientId });
        if (!opened.ok) {
          sendErrorAndClose(ws, opened.code, 1008);
          return;
        }
        ws.data.remoteDesktopSession = opened.session;
      },

      message(ws, data) {
        const handle = ws.data.remoteDesktopSession as RemoteDesktopSessionHandle | undefined;
        if (!handle || handle.closed) return;

        if (typeof data !== 'string') {
          handle.close('invalid_message', 1008);
          return;
        }

        const result = handle.handleMessage(data);
        if (!result.ok && result.code === 'invalid_message' && !handle.closed) {
          handle.close('invalid_message', 1008);
        }
      },

      close(ws) {
        const handle = ws.data.remoteDesktopSession as RemoteDesktopSessionHandle | undefined;
        if (handle) {
          handle.close();
        }
      },
    });
  }

  function disconnectClient(clientId: string) {
    if (!clientId || !active || active.closed) return;
    if (active.clientId === clientId) {
      cleanupConnection(active, 'authentication_required', 4001);
    }
  }

  function disconnectOwner(ownerKey: string) {
    if (!ownerKey || !active || active.closed) return;
    if (active.ownerKey === ownerKey) {
      cleanupConnection(active, 'authentication_required', 4001);
    }
  }

  function stopAll() {
    if (active && !active.closed) {
      cleanupConnection(active, 'desktop_ended', 1001);
    }
    try {
      getAdapter()?.stop?.();
    } catch {
      // Ignore adapter stop errors
    }
  }

  return {
    register,
    getCapability,
    openSession,
    disconnectClient,
    disconnectOwner,
    stopAll,
    hasActiveSession: () => Boolean(active && !active.closed),
  };
}

export type RemoteDesktopService = ReturnType<typeof createRemoteDesktopService>;
