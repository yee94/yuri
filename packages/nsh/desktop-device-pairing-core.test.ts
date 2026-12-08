import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAIRING_RELAY_URL,
  buildCreatePairingRequest,
  defaultPairingTransport,
  devicePlatformBadge,
  initialPairingRelayUrl,
  isPairedClientOnline,
  normalizePairingRelayUrl,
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
  });

  it('parses pairing transports, deduplicates relay endpoints, and selects defaults', () => {
    const opts = parsePairingTransports(
      {
        serverName: 'YYEEWANG-MC2',
        local: 'http://127.0.0.1:3000',
        lan: 'http://192.168.1.10:3000',
        relayAvailable: true,
        relayUrl: 'wss://relay.useyuri.top/ws',
        relayUrls: ['wss://relay.useyuri.top/ws', 'wss://relay-alt.example/ws?x=1'],
        relayUrlLocked: false,
      },
      false,
    );
    expect(opts).toEqual({
      serverName: 'YYEEWANG-MC2',
      localUrl: 'http://127.0.0.1:3000',
      lanUrl: 'http://192.168.1.10:3000',
      relayAvailable: true,
      relayUrl: 'wss://relay.useyuri.top/ws',
      relayUrls: ['wss://relay.useyuri.top/ws', 'wss://relay-alt.example/ws'],
      relayUrlLocked: false,
      remoteHost: false,
    });
    expect(defaultPairingTransport(opts)).toBe('relay');
    expect(initialPairingRelayUrl(opts, 'wss://custom.example/ws')).toBe('wss://custom.example/ws');

    const lockedOpts = { ...opts, relayUrlLocked: true };
    expect(initialPairingRelayUrl(lockedOpts, 'wss://custom.example/ws')).toBe('wss://relay.useyuri.top/ws');

    const remoteOpts = { ...opts, remoteHost: true };
    expect(initialPairingRelayUrl(remoteOpts, 'wss://custom.example/ws')).toBe('wss://relay.useyuri.top/ws');

    const lanOnly = parsePairingTransports(
      { local: 'http://127.0.0.1:3000', lan: 'http://192.168.1.10:3000', relayAvailable: false },
      false,
    );
    expect(defaultPairingTransport(lanOnly)).toBe('lan');
    expect(initialPairingRelayUrl(lanOnly, null)).toBe(DEFAULT_PAIRING_RELAY_URL);
  });

  it('maps transport mode + fallback to exact pairing session request payloads', () => {
    const opts = parsePairingTransports(
      {
        serverName: 'YYEEWANG-MC2',
        local: 'http://127.0.0.1:3000',
        lan: 'http://192.168.1.10:3000',
        relayAvailable: true,
        relayUrl: DEFAULT_PAIRING_RELAY_URL,
      },
      false,
    );

    expect(
      buildCreatePairingRequest({
        transport: 'relay',
        fallback: true,
        label: 'YYEEWANG-MC2',
        relayUrlInput: DEFAULT_PAIRING_RELAY_URL,
        opts,
      }),
    ).toEqual({
      ok: true,
      body: {
        label: 'YYEEWANG-MC2',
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
      pending: [{ id: 'p1', label: 'YYEEWANG-MC2', usesRelay: true }],
    });
    expect(pending).toEqual([{ id: 'p1', label: 'YYEEWANG-MC2', usesRelay: true, expiresAt: undefined }]);
  });
});
