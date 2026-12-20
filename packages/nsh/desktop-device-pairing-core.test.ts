import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAIRING_RELAY_URL,
  PAIRING_RELAY_URL_STORAGE_KEY,
  buildCreatePairingRequest,
  buildPairingRelayCandidates,
  defaultPairingTransport,
  devicePlatformBadge,
  formatRelayEndpointHost,
  initialPairingRelayUrl,
  isPairedClientOnline,
  normalizePairingRelayUrl,
  pairingRelayUrlStorageKey,
  parsePairedClients,
  parsePairingTransports,
  parsePendingPairings,
} from './desktop-device-pairing-core';

describe('desktop-device-pairing-core', () => {
  it('normalizes ws/wss relay URLs and rejects invalid or credentialed URLs', () => {
    expect(normalizePairingRelayUrl(' wss://relay.example/ws?token=1#frag ')).toBe('wss://relay.example/ws');
    expect(normalizePairingRelayUrl('ws://127.0.0.1:8787/ws')).toBe('ws://127.0.0.1:8787/ws');
    expect(normalizePairingRelayUrl('https://relay.example/ws')).toBeNull();
    expect(normalizePairingRelayUrl('wss://user:pass@relay.example/ws')).toBeNull();
    expect(normalizePairingRelayUrl('')).toBeNull();
    expect(formatRelayEndpointHost('wss://relay.aeodu.site/ws')).toBe('relay.aeodu.site');
    expect(formatRelayEndpointHost('wss://yee.devcloud.woa.com/relayp/ws')).toBe('yee.devcloud.woa.com/relayp/ws');
    expect(pairingRelayUrlStorageKey('local')).toBe(PAIRING_RELAY_URL_STORAGE_KEY);
    expect(pairingRelayUrlStorageKey('ssh:dev-1')).toBe(`${PAIRING_RELAY_URL_STORAGE_KEY}:ssh:dev-1`);
  });

  it('parses pairing transports, merges relayStatus endpoints, and chooses healthy remembered defaults', () => {
    const opts = parsePairingTransports(
      {
        serverName: 'ALICE-MAC',
        local: 'http://127.0.0.1:3000',
        lan: 'http://192.168.1.10:3000',
        relayAvailable: true,
        relayUrl: 'wss://relay.useyuri.top/ws',
        relayUrls: ['wss://relay.useyuri.top/ws'],
        relayUrlLocked: false,
      },
      false,
    );
    expect(opts).toEqual({
      serverName: 'ALICE-MAC',
      localUrl: 'http://127.0.0.1:3000',
      lanUrl: 'http://192.168.1.10:3000',
      relayAvailable: true,
      relayUrl: 'wss://relay.useyuri.top/ws',
      relayUrls: ['wss://relay.useyuri.top/ws'],
      relayEndpoints: [],
      relayUrlLocked: false,
      remoteHost: false,
    });
    expect(defaultPairingTransport(opts)).toBe('relay');
    // Custom remembered URLs stay remembered when not locked and not reported unhealthy
    expect(initialPairingRelayUrl(opts, 'wss://custom.example/ws')).toBe('wss://custom.example/ws');

    const withLiveStatus = parsePairingTransports(
      {
        serverName: 'ALICE-MAC',
        local: 'http://127.0.0.1:3000',
        lan: null,
        relayAvailable: true,
        relayUrl: 'wss://broken.example/ws',
        relayUrls: ['wss://broken.example/ws', 'wss://healthy.example/ws'],
      },
      false,
      {
        endpoints: [
          { relayUrl: 'wss://broken.example/ws', state: 'reconnecting', connectedClients: 0, lastError: '1011 upstream error' },
          { relayUrl: 'wss://healthy.example/ws', state: 'connected', connectedClients: 1 },
          { relayUrl: 'wss://extra.example/ws', state: 'standby', connectedClients: 0 },
        ],
      },
    );
    expect(withLiveStatus.relayUrls).toEqual([
      'wss://broken.example/ws',
      'wss://healthy.example/ws',
      'wss://extra.example/ws',
    ]);
    // Automatically skips an unhealthy primary or unhealthy remembered URL in favor of a connected endpoint
    expect(initialPairingRelayUrl(withLiveStatus, null)).toBe('wss://healthy.example/ws');
    expect(initialPairingRelayUrl(withLiveStatus, 'wss://broken.example/ws')).toBe('wss://healthy.example/ws');
    expect(initialPairingRelayUrl(withLiveStatus, 'wss://healthy.example/ws')).toBe('wss://healthy.example/ws');
    expect(initialPairingRelayUrl(withLiveStatus, 'wss://custom-new.example/ws')).toBe('wss://custom-new.example/ws');

    const candidates = buildPairingRelayCandidates(withLiveStatus, 'wss://healthy.example/ws');
    expect(candidates).toEqual([
      {
        url: 'wss://broken.example/ws',
        state: 'reconnecting',
        connectedClients: 0,
        lastError: '1011 upstream error',
        isPrimary: true,
        isRemembered: false,
      },
      {
        url: 'wss://healthy.example/ws',
        state: 'connected',
        connectedClients: 1,
        isPrimary: false,
        isRemembered: true,
      },
      {
        url: 'wss://extra.example/ws',
        state: 'standby',
        connectedClients: 0,
        isPrimary: false,
        isRemembered: false,
      },
    ]);

    const lockedOpts = { ...opts, relayUrlLocked: true };
    expect(initialPairingRelayUrl(lockedOpts, 'wss://custom.example/ws')).toBe('wss://relay.useyuri.top/ws');

    const lanOnly = parsePairingTransports(
      { local: 'http://127.0.0.1:3000', lan: 'http://192.168.1.10:3000', relayAvailable: false, relayUrls: [] },
      false,
    );
    expect(defaultPairingTransport(lanOnly)).toBe('lan');
    expect(initialPairingRelayUrl(lanOnly, null)).toBe(DEFAULT_PAIRING_RELAY_URL);
  });

  it('maps transport mode + fallback to exact pairing session request payloads', () => {
    const opts = parsePairingTransports(
      {
        serverName: 'ALICE-MAC',
        local: 'http://127.0.0.1:3000',
        lan: 'http://192.168.1.10:3000',
        relayAvailable: true,
        relayUrl: DEFAULT_PAIRING_RELAY_URL,
        relayUrls: [DEFAULT_PAIRING_RELAY_URL],
      },
      false,
    );

    expect(
      buildCreatePairingRequest({
        transport: 'relay',
        fallback: true,
        label: 'ALICE-MAC',
        relayUrlInput: DEFAULT_PAIRING_RELAY_URL,
        opts,
      }),
    ).toEqual({
      ok: true,
      body: {
        label: 'ALICE-MAC',
        allowedClientKinds: ['mobile', 'desktop'],
        serverUrl: 'http://192.168.1.10:3000',
        includeRelay: true,
        includeDirect: true,
        relayUrl: DEFAULT_PAIRING_RELAY_URL,
      },
    });

    expect(
      buildCreatePairingRequest({
        transport: 'relay',
        fallback: false,
        label: '  ',
        relayUrlInput: 'wss://self-hosted.example/ws',
        opts,
      }),
    ).toEqual({
      ok: true,
      body: {
        allowedClientKinds: ['mobile', 'desktop'],
        includeRelay: true,
        includeDirect: false,
        relayUrl: 'wss://self-hosted.example/ws',
      },
    });

    expect(
      buildCreatePairingRequest({
        transport: 'lan',
        fallback: false,
        label: 'Home',
        relayUrlInput: 'not-a-url',
        opts,
      }),
    ).toEqual({
      ok: true,
      body: {
        label: 'Home',
        allowedClientKinds: ['mobile', 'desktop'],
        serverUrl: 'http://192.168.1.10:3000',
        includeRelay: false,
        includeDirect: true,
      },
    });

    expect(
      buildCreatePairingRequest({
        transport: 'local',
        fallback: true,
        label: 'Local',
        relayUrlInput: 'not-a-url',
        opts,
      }),
    ).toEqual({
      ok: true,
      body: {
        label: 'Local',
        allowedClientKinds: ['mobile', 'desktop'],
        serverUrl: 'http://127.0.0.1:3000',
        includeRelay: false,
        includeDirect: true,
      },
    });

    expect(
      buildCreatePairingRequest({
        transport: 'relay',
        fallback: true,
        label: 'Bad',
        relayUrlInput: 'https://invalid.example',
        opts,
      }),
    ).toEqual({ ok: false, error: 'invalid_relay_url' });
  });

  it('parses paired clients, pending pairings, online state, and platform badges', () => {
    const now = Date.parse('2026-12-08T10:00:00Z');
    const clients = parsePairedClients({
      clients: [
        { id: 'c1', label: 'NSH Relay 验证', devicePlatform: 'ios', lastTransport: 'relay', lastUsedAt: '2026-12-08T09:59:30Z' },
        { id: 'c2', label: 'Local Mac', clientKind: 'desktop-local', devicePlatform: 'darwin' },
        { id: 'c3', label: 'Revoked', revokedAt: '2026-12-08T09:59:50Z', connected: true },
      ],
    });
    expect(clients).toHaveLength(3);
    expect(isPairedClientOnline(clients[0]!, now)).toBe(true);
    expect(isPairedClientOnline(clients[1]!, now)).toBe(true);
    expect(isPairedClientOnline(clients[2]!, now)).toBe(false);

    expect(devicePlatformBadge('ios')).toEqual({ label: 'iOS', icon: 'device-ios' });
    expect(devicePlatformBadge('darwin')).toEqual({ label: 'macOS', icon: 'device-macos' });
    expect(devicePlatformBadge('win32')).toEqual({ label: 'Windows', icon: 'device-windows' });
    expect(devicePlatformBadge('unknown')).toBeNull();

    const pending = parsePendingPairings({
      pending: [{ id: 'p1', label: 'ALICE-MAC', usesRelay: true }],
    });
    expect(pending).toEqual([{ id: 'p1', label: 'ALICE-MAC', usesRelay: true, expiresAt: undefined }]);
  });
});
