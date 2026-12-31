import { formatTandemLogin, parseTandemLogin } from '../ui/src/lib/tandemLogin';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readTandemBuildProfile, stageTandemBuildProfile } from './scripts/tandem-build-profile.mjs';
import { mapSwarmError, parseSwarmStatus } from './swarm-bridge';
import { formatSwarmRecovery, parseSwarmRecovery, recoverSwarmAccount } from './swarm-account-input';

const VALID_ISSUER = 'a'.repeat(64);

describe('YURI_TANDEM_BUILD_PROFILE staging (shared swarm-sdks policy) & SwarmStatus parsing', () => {
  it('returns null when YURI_TANDEM_BUILD_PROFILE is unset', async () => {
    expect(await readTandemBuildProfile({})).toBeNull();
  });

  it('validates and stages HTTPS/WSS and loopback profiles via shared swarm-sdks validator', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'um-profile-test-'));
    try {
      const profilePath = path.join(dir, 'profile.json');
      await writeFile(
        profilePath,
        JSON.stringify({
          directoryUrl: 'https://tandem.example.test/',
          issuerId: VALID_ISSUER,
          relayUrl: 'wss://relay.example.test/v1/relay/service-v1',
        }),
        'utf8',
      );
      const staged = await stageTandemBuildProfile(dir, { YURI_TANDEM_BUILD_PROFILE: profilePath });
      expect(staged).not.toBeNull();
      expect(staged?.profile).toEqual({
        directoryUrl: 'https://tandem.example.test',
        issuerId: VALID_ISSUER,
        relayUrl: 'wss://relay.example.test/v1/relay/service-v1',
      });
      const written = JSON.parse(await readFile(path.join(dir, 'TandemBuildProfile.json'), 'utf8'));
      expect(written).toEqual(staged?.profile);

      const loopbackPath = path.join(dir, 'loopback.json');
      await writeFile(
        loopbackPath,
        JSON.stringify({
          directoryUrl: 'http://127.0.0.1:18789/',
          issuerId: VALID_ISSUER,
          relayUrl: 'ws://127.0.0.1:18789/v1/relay/service-v1',
        }),
        'utf8',
      );
      const loopback = await readTandemBuildProfile({ YURI_TANDEM_BUILD_PROFILE: loopbackPath });
      expect(loopback).toEqual({
        directoryUrl: 'http://127.0.0.1:18789',
        issuerId: VALID_ISSUER,
        relayUrl: 'ws://127.0.0.1:18789/v1/relay/service-v1',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects non-loopback cleartext http/ws, invalid issuerId, unknown fields, and embedded credentials', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'um-profile-invalid-'));
    try {
      const cleartextLan = path.join(dir, 'cleartext-lan.json');
      await writeFile(cleartextLan, JSON.stringify({ directoryUrl: 'http://10.0.2.2:18789', issuerId: VALID_ISSUER }), 'utf8');
      await expect(readTandemBuildProfile({ YURI_TANDEM_BUILD_PROFILE: cleartextLan })).rejects.toThrow(/https|loopback|protocol/i);

      const cleartextWs = path.join(dir, 'cleartext-ws.json');
      await writeFile(
        cleartextWs,
        JSON.stringify({ directoryUrl: 'https://tandem.example.test', issuerId: VALID_ISSUER, relayUrl: 'ws://192.168.1.10:8780/v1/relay/service-v1' }),
        'utf8',
      );
      await expect(readTandemBuildProfile({ YURI_TANDEM_BUILD_PROFILE: cleartextWs })).rejects.toThrow(/wss|loopback|protocol/i);

      const badIssuer = path.join(dir, 'bad-issuer.json');
      await writeFile(badIssuer, JSON.stringify({ directoryUrl: 'https://tandem.example.test', issuerId: 'not-hex' }), 'utf8');
      await expect(readTandemBuildProfile({ YURI_TANDEM_BUILD_PROFILE: badIssuer })).rejects.toThrow(/64-character/);

      const badCreds = path.join(dir, 'bad-creds.json');
      await writeFile(badCreds, JSON.stringify({ directoryUrl: 'https://user:pass@tandem.example.test', issuerId: VALID_ISSUER }), 'utf8');
      await expect(readTandemBuildProfile({ YURI_TANDEM_BUILD_PROFILE: badCreds })).rejects.toThrow(/credentials/);

      const extraField = path.join(dir, 'extra-field.json');
      await writeFile(extraField, JSON.stringify({ directoryUrl: 'https://tandem.example.test', issuerId: VALID_ISSUER, token: 'nope' }), 'utf8');
      await expect(readTandemBuildProfile({ YURI_TANDEM_BUILD_PROFILE: extraField })).rejects.toThrow(/disallowed field/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('parses hasBuiltInProfile, usingBuiltInProfile, and relayUrl truthfully in parseSwarmStatus', () => {
    const st = parseSwarmStatus({
      available: true,
      connected: false,
      accountState: 'signed_out',
      directoryUrl: 'https://tandem.example.test',
      relayUrl: 'wss://tandem.example.test/v1/relay/service-v1',
      issuerId: VALID_ISSUER,
      hasBuiltInProfile: true,
      usingBuiltInProfile: true,
      devices: [],
    });
    expect(st.available).toBe(true);
    expect(st.connected).toBe(false);
    expect(st.hasBuiltInProfile).toBe(true);
    expect(st.usingBuiltInProfile).toBe(true);
    expect(st.relayUrl).toBe('wss://tandem.example.test/v1/relay/service-v1');
  });

  it('maps native stale_membership rejection messages to error.code === stale_membership for recoverSwarmAccount retry', async () => {
    const iosErr = mapSwarmError(new Error('stale_membership: recover failed: stale_membership'));
    expect(iosErr.code).toBe('stale_membership');

    const androidErr = mapSwarmError(new Error('stale_membership: recover failed'));
    expect(androidErr.code).toBe('stale_membership');

    const tried: number[] = [];
    const recovered = await recoverSwarmAccount(1, async expectedEpoch => {
      tried.push(expectedEpoch);
      if (expectedEpoch < 3) {
        throw mapSwarmError(new Error('stale_membership: recover failed'));
      }
      return { state: 'active', membershipEpoch: expectedEpoch };
    });
    expect(tried).toEqual([1, 2, 3]);
    expect(recovered).toEqual({ state: 'active', membershipEpoch: 3 });

    // Confirm invite & recovery roundtrip isolation
    const login = { issuerId: 'a'.repeat(64), ticket: 'b'.repeat(64) };
  const invite = formatTandemLogin(login);
    const recovery = formatSwarmRecovery({
      accountId: 'studio',
      networkId: 'net-1',
      accountRecoveryKey: 'cd'.repeat(32),
      membershipEpoch: 2,
    });
    expect(parseTandemLogin(invite)).toEqual(login);
    expect(parseSwarmRecovery(recovery)).toEqual({
      accountId: 'studio',
      networkId: 'net-1',
      accountRecoveryKey: 'cd'.repeat(32),
      expectedEpoch: 2,
    });
    expect(parseTandemLogin(recovery)).toBeNull();
    expect(parseSwarmRecovery(invite)).toBeNull();
  });
});
