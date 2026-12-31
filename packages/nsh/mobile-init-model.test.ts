import { describe, expect, test } from 'vitest';
import {
  connectErrorKey,
  homeSurfacePhase,
  isCameraScanCancelled,
  isLoginUrlAttempt,
  isSwarmAccountSignedIn,
  loginTicketErrorKey,
  parseLoginLink,
} from './mobile-init-model';

const conn = { id: 'h1', label: 'Mac Studio', url: 'wss://relay.example/ws', lastUsedAt: 1000, transport: 'relay' as const };
const ISSUER = '0123456789abcdef'.repeat(4);
const TICKET = 'fedcba9876543210'.repeat(4);

describe('mobile initialization state machine & connect error mapping', () => {
  test('separates cold startup splash, 8s recovery, relayAuthFailed, transient reconnects, welcome, and connected states', () => {
    const saved = { connectionsReady: true, connection: conn, connections: [conn], online: false, authExpired: false };
    const connected = { ...saved, everConnectedForHost: true };
    expect(homeSurfacePhase({ ...saved, connectionsReady: false, connection: null, connections: [] })).toEqual({ phase: 'splash', connectingLabel: null, recovery: 'none' });
    expect(homeSurfacePhase({ ...saved, connection: null, connections: [] })).toEqual({ phase: 'welcome', hasSaved: false, latest: null });
    expect(homeSurfacePhase({ ...saved, connection: null })).toEqual({ phase: 'welcome', hasSaved: true, latest: conn });
    expect(homeSurfacePhase(saved)).toEqual({ phase: 'splash', connectingLabel: 'Mac Studio', recovery: 'none' });
    expect(homeSurfacePhase({ ...saved, recoveryElapsed: true })).toEqual({ phase: 'splash', connectingLabel: 'Mac Studio', recovery: 'network' });
    expect(homeSurfacePhase({ ...saved, relayAuthFailed: true })).toEqual({ phase: 'splash', connectingLabel: 'Mac Studio', recovery: 'none' });
    expect(homeSurfacePhase({ ...saved, relayAuthFailed: true, recoveryElapsed: true })).toEqual({ phase: 'splash', connectingLabel: 'Mac Studio', recovery: 'network' });
    expect(homeSurfacePhase({ ...saved, authExpired: true })).toEqual({ phase: 'welcome', hasSaved: true, latest: conn, pendingReason: 'pairing' });
    expect(homeSurfacePhase({ ...connected, online: true })).toEqual({ phase: 'connected' });
    expect(homeSurfacePhase(connected)).toEqual({ phase: 'connected' });
    expect(homeSurfacePhase({ ...connected, authExpired: true })).toEqual({ phase: 'welcome', hasSaved: true, latest: conn, pendingReason: 'pairing' });
    expect(homeSurfacePhase({ ...connected, relayAuthFailed: true, recoveryElapsed: true })).toEqual({ phase: 'connected' });
  });

  test('maps structured native connect and camera errors without exposing raw payloads', () => {
    expect(isCameraScanCancelled(new Error('camera_cancelled'))).toBe(true);
    expect(isCameraScanCancelled(new Error('camera_scan_cancelled'))).toBe(true);
    expect(isCameraScanCancelled(new Error('扫描已取消'))).toBe(true);
    expect(isCameraScanCancelled(new Error('camera_denied'))).toBe(false);

    expect(connectErrorKey(new Error('invalid_pairing'))).toBe('mobile.connect.link.invalid');
    expect(connectErrorKey(new Error('pairing_expired'))).toBe('mobile.connect.pairing.expired');
    expect(connectErrorKey(new Error('pairing_unreachable'))).toBe('mobile.connect.error.unreachable');
    expect(connectErrorKey(new Error('host_unavailable'))).toBe('mobile.connect.error.unreachable');
    expect(connectErrorKey(new Error('host_mismatch'))).toBe('mobile.connect.error.unreachable');
    expect(connectErrorKey(new Error('pairing_failed'))).toBe('mobile.connect.error.authRequired');
    expect(connectErrorKey(new Error('auth_required'))).toBe('mobile.connect.error.authRequired');
    expect(connectErrorKey(new Error('unlock_failed'))).toBe('mobile.connect.error.passwordFailed');
    expect(connectErrorKey(new Error('invalid_url'))).toBe('mobile.connect.error.invalidUrl');
    expect(connectErrorKey(new Error('camera_denied'))).toBe('mobile.connect.scan.permissionDenied');
    expect(connectErrorKey(new Error('camera_permission_denied'))).toBe('mobile.connect.scan.permissionDenied');
    expect(connectErrorKey(new Error('camera_unavailable'))).toBe('mobile.connect.scan.unsupported');
    expect(connectErrorKey(new Error('connection_editor_stale'))).toBe('mobile.instances.nativeEditor.stale');
  });

  test('parses strict Tandem login links via shared parser and rejects legacy connect and plain URLs', () => {
    expect(parseLoginLink(`  yuri://login?issuer=${ISSUER}&ticket=${TICKET}\n`)).toEqual({
      kind: 'login',
      login: { issuerId: ISSUER, ticket: TICKET },
    });
    expect(parseLoginLink(`yuri://login?ticket=${TICKET}&issuer=${ISSUER}`)).toEqual({
      kind: 'login',
      login: { issuerId: ISSUER, ticket: TICKET },
    });
    expect(parseLoginLink('yuri://connect?v=2&p=abc123')).toEqual({ kind: 'invalid' });
    expect(parseLoginLink('https://yuri.local:2606/')).toEqual({ kind: 'invalid' });
    expect(parseLoginLink('http://192.168.1.10:3000')).toEqual({ kind: 'invalid' });
    expect(parseLoginLink(`yuri://login?issuer=${ISSUER}&ticket=${TICKET}&extra=1`)).toEqual({ kind: 'invalid' });
    expect(parseLoginLink(`yuri://login?issuer=${ISSUER.toUpperCase()}&ticket=${TICKET}`)).toEqual({ kind: 'invalid' });
    expect(parseLoginLink('not-a-valid-code')).toEqual({ kind: 'invalid' });
    expect(isLoginUrlAttempt('yuri://login?bad=1')).toBe(true);
    expect(isLoginUrlAttempt('yuri://session/s1')).toBe(false);
  });

  test('maps login ticket errors and detects already-signed-in Swarm accounts', () => {
    expect(loginTicketErrorKey(new Error('already_signed_in'))).toBe('settings.swarm.login.alreadySignedIn');
    expect(loginTicketErrorKey({ code: 'already_signed_in', message: 'already signed in' })).toBe('settings.swarm.login.alreadySignedIn');
    expect(loginTicketErrorKey(new Error('issuer_mismatch'))).toBe('settings.swarm.login.invalid');
    expect(loginTicketErrorKey(new Error('ticket_expired'))).toBe('settings.swarm.login.invalid');
    expect(loginTicketErrorKey({ code: 'denied', message: 'denied' })).toBe('settings.swarm.login.invalid');
    expect(loginTicketErrorKey(new Error('camera_denied'))).toBe('mobile.connect.scan.permissionDenied');
    expect(loginTicketErrorKey(new Error('camera_unavailable'))).toBe('mobile.connect.scan.unsupported');
    expect(loginTicketErrorKey(new Error('network timeout'))).toBe('settings.swarm.toast.actionFailed');

    expect(isSwarmAccountSignedIn({ available: true, connected: true, accountState: 'active', devices: [] })).toBe(true);
    expect(isSwarmAccountSignedIn({ available: true, connected: false, accountState: 'active', devices: [] })).toBe(true);
    expect(isSwarmAccountSignedIn({ available: true, connected: false, accountState: 'pending', devices: [] })).toBe(false);
    expect(isSwarmAccountSignedIn({ available: true, connected: false, accountState: 'signed_out', devices: [] })).toBe(false);
    expect(isSwarmAccountSignedIn({ available: true, connected: false, accountState: 'revoked', devices: [] })).toBe(false);
    expect(isSwarmAccountSignedIn(null)).toBe(false);
  });
});
