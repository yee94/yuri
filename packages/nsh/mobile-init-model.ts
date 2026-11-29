import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { connectionEditorFailureKey } from './connection-editor-core';
import { feedbackErrorKey } from './error-feedback';
import type { Connection } from './model';

export type HomeSurfacePhase =
  | { phase: 'splash'; connectingLabel: string | null; recovery: 'none' | 'network' | 'relay_auth' }
  | { phase: 'welcome'; hasSaved: boolean; latest: Connection | null; pendingReason?: 'pairing' }
  | { phase: 'connected'; banner: 'none' | 'connecting' | 'auth-expired' | 'relay-auth' | 'offline' };

export function homeSurfacePhase(state: {
  connectionsReady: boolean;
  connection: Connection | null;
  connections: readonly Connection[];
  online: boolean;
  loading: boolean;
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
  if (!everConnected) {
    if (state.authExpired) {
      return {
        phase: 'welcome',
        hasSaved: state.connections.length > 0,
        latest: state.connection,
        pendingReason: 'pairing',
      };
    }
    if (!state.online || state.relayAuthFailed) {
      return {
        phase: 'splash',
        connectingLabel: state.connection.label,
        recovery: state.relayAuthFailed ? 'relay_auth' : state.recoveryElapsed ? 'network' : 'none',
      };
    }
  }
  const banner = state.authExpired
    ? 'auth-expired'
    : state.relayAuthFailed
      ? 'relay-auth'
      : !state.online
        ? state.loading
          ? 'connecting'
          : 'offline'
        : 'none';
  return { phase: 'connected', banner };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return typeof error === 'string' ? error : '';
}

export function isCameraScanCancelled(error: unknown): boolean {
  const msg = errorMessage(error);
  return msg === 'camera_cancelled' || msg === '扫描已取消';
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
      return 'mobile.connect.scan.permissionDenied';
    case 'camera_unavailable':
      return 'mobile.connect.scan.unsupported';
    default:
      if (msg.startsWith('connection_editor_')) return connectionEditorFailureKey(error);
      return feedbackErrorKey(error);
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
