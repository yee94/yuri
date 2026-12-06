import { describe, expect, test } from 'vitest';
import { connectErrorKey, homeSurfacePhase, isCameraScanCancelled, parseDirectOrPairingScan, scanConnectingLabel } from './mobile-init-model';

const conn = { id: 'h1', label: 'Mac Studio', url: 'wss://relay.example/ws', lastUsedAt: 1000, transport: 'relay' as const };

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

  test('parses pairing links and direct origin QR values strictly', () => {
    expect(parseDirectOrPairingScan('  yuri://connect?v=2&p=abc123  ')).toEqual({ kind: 'pairing', link: 'yuri://connect?v=2&p=abc123' });
    expect(parseDirectOrPairingScan('https://yuri.local:2606/')).toEqual({ kind: 'url', url: 'https://yuri.local:2606' });
    expect(parseDirectOrPairingScan('http://192.168.1.10:3000')).toEqual({ kind: 'url', url: 'http://192.168.1.10:3000' });
    expect(parseDirectOrPairingScan('yuri://connect?v=1&p=abc')).toEqual({ kind: 'invalid' });
    expect(parseDirectOrPairingScan('https://user:secret@bad.example')).toEqual({ kind: 'invalid' });
    expect(parseDirectOrPairingScan('not-a-valid-code')).toEqual({ kind: 'invalid' });
  });

  test('extracts connecting labels from UTF-8 pairing payloads and direct origins', () => {
    const encoded = Buffer.from(JSON.stringify({ v: 2, label: '工作室 Mac Studio', pairingId: 'p1', secret: 's1' }), 'utf8').toString('base64url');
    expect(scanConnectingLabel(parseDirectOrPairingScan(`yuri://connect?v=2&p=${encoded}`))).toBe('工作室 Mac Studio');
    const noLabel = Buffer.from(JSON.stringify({ v: 2, pairingId: 'p1', secret: 's1' }), 'utf8').toString('base64url');
    expect(scanConnectingLabel(parseDirectOrPairingScan(`yuri://connect?v=2&p=${noLabel}`))).toBeNull();
    expect(scanConnectingLabel(parseDirectOrPairingScan('yuri://connect?v=2&p=%%%invalid'))).toBeNull();
    expect(scanConnectingLabel(parseDirectOrPairingScan('http://192.168.1.10:3000/'))).toBe('192.168.1.10:3000');
    expect(scanConnectingLabel(parseDirectOrPairingScan('invalid'))).toBeNull();
  });
});
