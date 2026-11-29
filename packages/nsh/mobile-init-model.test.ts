import { describe, expect, test } from 'vitest';
import { connectErrorKey, homeSurfacePhase, isCameraScanCancelled, parseDirectOrPairingScan } from './mobile-init-model';

const conn = { id: 'h1', label: 'Mac Studio', url: 'wss://relay.example/ws', lastUsedAt: 1000, transport: 'relay' as const };

describe('mobile initialization state machine & connect error mapping', () => {
  test('separates cold startup splash, 8s recovery, relayAuthFailed, transient reconnects, welcome, and connected states', () => {
    expect(homeSurfacePhase({ connectionsReady: false, connection: null, connections: [], online: false, loading: true, authExpired: false })).toEqual({ phase: 'splash', connectingLabel: null, recovery: 'none' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: null, connections: [], online: false, loading: false, authExpired: false })).toEqual({ phase: 'welcome', hasSaved: false, latest: null });
    expect(homeSurfacePhase({ connectionsReady: true, connection: null, connections: [conn], online: false, loading: false, authExpired: false })).toEqual({ phase: 'welcome', hasSaved: true, latest: conn });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: false, loading: true, authExpired: false })).toEqual({ phase: 'splash', connectingLabel: 'Mac Studio', recovery: 'none' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: false, loading: false, authExpired: false, recoveryElapsed: true })).toEqual({ phase: 'splash', connectingLabel: 'Mac Studio', recovery: 'network' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: false, loading: false, authExpired: false, relayAuthFailed: true })).toEqual({ phase: 'splash', connectingLabel: 'Mac Studio', recovery: 'relay_auth' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: false, loading: false, authExpired: true })).toEqual({ phase: 'welcome', hasSaved: true, latest: conn, pendingReason: 'pairing' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: true, loading: true, authExpired: true })).toEqual({ phase: 'welcome', hasSaved: true, latest: conn, pendingReason: 'pairing' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: true, loading: false, authExpired: false, everConnectedForHost: true })).toEqual({ phase: 'connected', banner: 'none' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: false, loading: true, authExpired: false, everConnectedForHost: true })).toEqual({ phase: 'connected', banner: 'connecting' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: false, loading: false, authExpired: false, everConnectedForHost: true })).toEqual({ phase: 'connected', banner: 'offline' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: false, loading: false, authExpired: true, everConnectedForHost: true })).toEqual({ phase: 'connected', banner: 'auth-expired' });
    expect(homeSurfacePhase({ connectionsReady: true, connection: conn, connections: [conn], online: false, loading: false, authExpired: false, relayAuthFailed: true, everConnectedForHost: true })).toEqual({ phase: 'connected', banner: 'relay-auth' });
  });

  test('maps structured native connect and camera errors without exposing raw payloads', () => {
    expect(isCameraScanCancelled(new Error('camera_cancelled'))).toBe(true);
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
});
