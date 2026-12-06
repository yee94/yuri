import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { connectionEditorFailureKey } from './connection-editor-core';
import type { Connection } from './model';

export type HomeSurfacePhase =
  | { phase: 'splash'; connectingLabel: string | null; recovery: 'none' | 'network' }
  | { phase: 'welcome'; hasSaved: boolean; latest: Connection | null; pendingReason?: 'pairing' }
  | { phase: 'connected' };

export function homeSurfacePhase(state: {
  connectionsReady: boolean;
  connection: Connection | null;
  connections: readonly Connection[];
  online: boolean;
  authExpired: boolean;
  relayAuthFailed?: boolean;
  everConnectedForHost?: boolean;
  recoveryElapsed?: boolean;
}): HomeSurfacePhase {
  if (!state.connectionsReady) {
    return { phase: 'splash', connectingLabel: null, recovery: 'none' };
  }
  if (!state.connection) {
    return {
      phase: 'welcome',
      hasSaved: state.connections.length > 0,
      latest: state.connections[0] ?? null,
    };
  }
  const everConnected = state.everConnectedForHost ?? false;
  if (state.authExpired) {
    return {
      phase: 'welcome',
      hasSaved: state.connections.length > 0,
      latest: state.connection,
      pendingReason: 'pairing',
    };
  }
  if (!everConnected && (!state.online || state.relayAuthFailed)) {
    return {
      phase: 'splash',
      connectingLabel: state.connection.label,
      recovery: state.recoveryElapsed ? 'network' : 'none',
    };
  }
  return { phase: 'connected' };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return typeof error === 'string' ? error : '';
}

export function isCameraScanCancelled(error: unknown): boolean {
  const msg = errorMessage(error);
  return msg === 'camera_cancelled' || msg === 'camera_scan_cancelled' || msg === '扫描已取消';
}

export function connectErrorKey(error: unknown): I18nKey {
  const msg = errorMessage(error).trim();
  switch (msg) {
    case 'invalid_pairing':
      return 'mobile.connect.link.invalid';
    case 'pairing_expired':
      return 'mobile.connect.pairing.expired';
    case 'pairing_unreachable':
    case 'host_unavailable':
    case 'host_mismatch':
      return 'mobile.connect.error.unreachable';
    case 'pairing_failed':
    case 'auth_required':
      return 'mobile.connect.error.authRequired';
    case 'unlock_failed':
      return 'mobile.connect.error.passwordFailed';
    case 'invalid_url':
      return 'mobile.connect.error.invalidUrl';
    case 'camera_denied':
    case 'camera_permission_denied':
      return 'mobile.connect.scan.permissionDenied';
    case 'camera_unavailable':
      return 'mobile.connect.scan.unsupported';
    default:
      if (msg.startsWith('connection_editor_')) return connectionEditorFailureKey(error);
      return 'mobile.connect.error.unreachable';
  }
}

export function parseDirectOrPairingScan(raw: string): { kind: 'pairing'; link: string } | { kind: 'url'; url: string } | { kind: 'invalid' } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 16384 || /[\s\u0000-\u001f]/.test(trimmed)) return { kind: 'invalid' };
  const pairingMatch = /^yuri:\/\/connect\?(.*)$/i.exec(trimmed);
  if (pairingMatch) {
    const pairs = pairingMatch[1].split('&');
    let version = '';
    let payload = '';
    for (const pair of pairs) {
      const idx = pair.indexOf('=');
      if (idx < 0) continue;
      const key = pair.slice(0, idx);
      const value = pair.slice(idx + 1);
      if (key === 'v') version = value;
      else if (key === 'p') payload = value;
    }
    if (version === '2' && payload.length > 0) return { kind: 'pairing', link: trimmed };
    return { kind: 'invalid' };
  }
  const urlMatch = /^(https?):\/\/([^/?#@]+)(\/?)$/i.exec(trimmed);
  if (urlMatch && !trimmed.includes('\\')) {
    return { kind: 'url', url: trimmed.replace(/\/+$/, '') };
  }
  return { kind: 'invalid' };
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64UrlUtf8(encoded: string): string | null {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padding);
  if (padded.length % 4 !== 0) return null;
  const bytes: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    const a = BASE64_ALPHABET.indexOf(padded[i]!);
    const b = BASE64_ALPHABET.indexOf(padded[i + 1]!);
    const c = padded[i + 2] === '=' ? -1 : BASE64_ALPHABET.indexOf(padded[i + 2]!);
    const d = padded[i + 3] === '=' ? -1 : BASE64_ALPHABET.indexOf(padded[i + 3]!);
    if (a < 0 || b < 0 || (padded[i + 2] !== '=' && c < 0) || (padded[i + 3] !== '=' && d < 0)) return null;
    bytes.push((a << 2) | (b >> 4));
    if (c >= 0) bytes.push(((b & 0x0f) << 4) | (c >> 2));
    if (d >= 0) bytes.push(((c & 0x03) << 6) | d);
  }
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp = (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      return null;
    }
  }
  return out;
}

export function scanConnectingLabel(parsed: ReturnType<typeof parseDirectOrPairingScan>): string | null {
  if (parsed.kind === 'url') {
    const host = parsed.url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    return host || null;
  }
  if (parsed.kind !== 'pairing') return null;
  const queryIndex = parsed.link.indexOf('?');
  if (queryIndex < 0) return null;
  let encoded = '';
  for (const pair of parsed.link.slice(queryIndex + 1).split('&')) {
    const idx = pair.indexOf('=');
    if (idx >= 0 && pair.slice(0, idx) === 'p') {
      encoded = pair.slice(idx + 1);
      break;
    }
  }
  if (!encoded) return null;
  try {
    const text = decodeBase64UrlUtf8(decodeURIComponent(encoded));
    if (!text) return null;
    const payload = JSON.parse(text) as Record<string, unknown>;
    const label = typeof payload?.label === 'string' ? payload.label.trim() : '';
    return label || null;
  } catch {
    return null;
  }
}
