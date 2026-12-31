import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { parseTandemLogin, type TandemLogin } from '../ui/src/lib/tandemLogin';
import { connectionEditorFailureKey } from './connection-editor-core';
import type { Connection } from './model';
import type { SwarmStatus } from './swarm-types';

export type HomeSurfacePhase =
  | { phase: 'splash'; connectingLabel: string | null; recovery: 'none' | 'network' }
  | { phase: 'welcome'; hasSaved: boolean; latest: Connection | null; pendingReason?: 'pairing' }
  | { phase: 'connected' };

export function homeSurfacePhase(s: {
  connectionsReady: boolean; connection: Connection | null; connections: readonly Connection[];
  online: boolean; authExpired: boolean; relayAuthFailed?: boolean; everConnectedForHost?: boolean; recoveryElapsed?: boolean;
}): HomeSurfacePhase {
  if (!s.connectionsReady) return { phase: 'splash', connectingLabel: null, recovery: 'none' };
  if (!s.connection) return { phase: 'welcome', hasSaved: s.connections.length > 0, latest: s.connections[0] ?? null };
  if (s.authExpired) return { phase: 'welcome', hasSaved: s.connections.length > 0, latest: s.connection, pendingReason: 'pairing' };
  if (!(s.everConnectedForHost ?? false) && (!s.online || s.relayAuthFailed)) return { phase: 'splash', connectingLabel: s.connection.label, recovery: s.recoveryElapsed ? 'network' : 'none' };
  return { phase: 'connected' };
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message
    : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message
    : typeof error === 'string' ? error : '';

export const isCameraScanCancelled = (error: unknown): boolean =>
  ['camera_cancelled', 'camera_scan_cancelled', '扫描已取消'].includes(errorMessage(error));

const CONNECT_ERROR_KEYS: Readonly<Record<string, I18nKey>> = {
  invalid_pairing: 'mobile.connect.link.invalid', pairing_expired: 'mobile.connect.pairing.expired',
  pairing_unreachable: 'mobile.connect.error.unreachable', host_unavailable: 'mobile.connect.error.unreachable',
  host_mismatch: 'mobile.connect.error.unreachable', pairing_failed: 'mobile.connect.error.authRequired',
  auth_required: 'mobile.connect.error.authRequired', unlock_failed: 'mobile.connect.error.passwordFailed',
  invalid_url: 'mobile.connect.error.invalidUrl', camera_denied: 'mobile.connect.scan.permissionDenied',
  camera_permission_denied: 'mobile.connect.scan.permissionDenied', camera_unavailable: 'mobile.connect.scan.unsupported',
};

export function connectErrorKey(error: unknown): I18nKey {
  const msg = errorMessage(error).trim();
  return CONNECT_ERROR_KEYS[msg] ?? (msg.startsWith('connection_editor_') ? connectionEditorFailureKey(error) : 'mobile.connect.error.unreachable');
}

const LOGIN_TICKET_ERROR_KEYS: Readonly<Record<string, I18nKey>> = {
  already_signed_in: 'settings.swarm.login.alreadySignedIn',
  alreadysignedin: 'settings.swarm.login.alreadySignedIn',
  account_already_active: 'settings.swarm.login.alreadySignedIn',
  invalid_login_ticket: 'settings.swarm.login.invalid',
  invalid_ticket: 'settings.swarm.login.invalid',
  invalid_argument: 'settings.swarm.login.invalid',
  ticket_invalid: 'settings.swarm.login.invalid',
  ticket_expired: 'settings.swarm.login.invalid',
  ticket_used: 'settings.swarm.login.invalid',
  expired: 'settings.swarm.login.invalid',
  not_found: 'settings.swarm.login.invalid',
  issuer_mismatch: 'settings.swarm.login.invalid',
  untrusted_issuer: 'settings.swarm.login.invalid',
  denied: 'settings.swarm.login.invalid',
  camera_denied: 'mobile.connect.scan.permissionDenied',
  camera_permission_denied: 'mobile.connect.scan.permissionDenied',
  camera_unavailable: 'mobile.connect.scan.unsupported',
};

export function loginTicketErrorKey(error: unknown): I18nKey {
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code.trim().toLowerCase()
    : '';
  const msg = errorMessage(error).trim().toLowerCase();
  if (code && LOGIN_TICKET_ERROR_KEYS[code]) return LOGIN_TICKET_ERROR_KEYS[code];
  if (msg && LOGIN_TICKET_ERROR_KEYS[msg]) return LOGIN_TICKET_ERROR_KEYS[msg];
  if (msg.includes('already_signed_in') || msg.includes('already signed in') || msg.includes('sign out')) {
    return 'settings.swarm.login.alreadySignedIn';
  }
  if (
    msg.includes('ticket') ||
    msg.includes('issuer') ||
    msg.includes('expired') ||
    msg.includes('invalid')
  ) {
    return 'settings.swarm.login.invalid';
  }
  if (code === 'unavailable' || msg.includes('unreachable') || msg.includes('network')) {
    return 'settings.swarm.toast.actionFailed';
  }
  return 'settings.swarm.toast.actionFailed';
}

export function isSwarmAccountSignedIn(status?: SwarmStatus | null): boolean {
  if (!status) return false;
  if (status.accountState === 'revoked' || status.accountState === 'signed_out' || status.accountState === 'expired' || status.accountState === 'rejected') {
    return false;
  }
  return status.connected === true || status.accountState === 'active';
}

export type ParsedLoginLink = { kind: 'login'; login: TandemLogin } | { kind: 'invalid' };

export function parseLoginLink(raw: string): ParsedLoginLink {
  if (typeof raw !== 'string') return { kind: 'invalid' };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 16384) return { kind: 'invalid' };
  const login = parseTandemLogin(trimmed);
  return login ? { kind: 'login', login } : { kind: 'invalid' };
}

export function isLoginUrlAttempt(raw: string): boolean {
  const trimmed = raw.trim();
  return /^yuri:\/\/login(?:$|[/?#])/i.test(trimmed);
}
