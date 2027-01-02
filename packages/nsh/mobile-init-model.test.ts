import { describe, expect, test } from 'vitest';
import { formatTandemEnrollment, parseTandemEnrollment, tandemDirectoryInput } from '../ui/src/lib/tandemLogin';
import {
  connectErrorKey,
  isCameraScanCancelled,
  isLoginUrlAttempt,
  isSwarmAccountSignedIn,
  loginTicketErrorKey,
  parseLoginLink,
} from './mobile-init-model';

const ISSUER = '0123456789abcdef'.repeat(4);
const TICKET = 'fedcba9876543210'.repeat(4);

describe('mobile initialization state machine & connect error mapping', () => {
  test('admission accepts a complete SDK line but never reinterprets account secrets as a network ID', () => {
    const input = { directoryUrl: 'https://directory.example.test', issuerId: ISSUER, accountId: 'dev-1', networkId: `net-${'a'.repeat(32)}` };
    const line = formatTandemEnrollment(input);
    expect(parseTandemEnrollment(` ${line.replaceAll(' ', '\n')} `)).toEqual(input);
    expect(parseLoginLink(line).kind).toBe('invalid');
    expect(parseTandemEnrollment(`${input.directoryUrl}/account ${ISSUER} dev-1 ${TICKET}`)).toBeNull();
    expect(parseTandemEnrollment(`${input.directoryUrl} ${ISSUER} dev-1 ${TICKET}`)).toBeNull();
    expect(parseTandemEnrollment(`${line} extra`)).toBeNull();
    expect(tandemDirectoryInput(`${input.directoryUrl}/profile.json`)).toBe(input.directoryUrl);
    for (const unsafe of [line, 'https://a:b@example.test', 'http://directory.example.test', `${input.directoryUrl}?ticket=test`]) {
      expect(tandemDirectoryInput(unsafe)).toBeNull();
    }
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
    expect(connectErrorKey(new Error('connection_editor_stale'))).toBe('mobile.connect.error.unreachable');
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
    expect(loginTicketErrorKey(new Error('issuer_mismatch'))).toBe('settings.swarm.login.directory');
    expect(loginTicketErrorKey(new Error('ticket_expired'))).toBe('settings.swarm.login.linkExpired');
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
