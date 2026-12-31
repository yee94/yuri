import { describe, expect, it } from 'vitest';
import type { Connection } from './model';
import type { SwarmIdentity, SwarmStatus } from './swarm-types';
import {
  formatMobileSwarmIdentityKey,
  isMobileHomeInteractive,
  isMobileSwarmConnected,
  isMobileSwarmRevokedOrSignedOut,
  isMobileSwarmSelected,
  mobileSwarmAuthorizedAccountKey,
  resolveMobileHomeShellKeys,
  resolveMobileHomeSurfacePhase,
  resolveMobileSwarmIdentity,
} from './mobile-swarm-home';

const swarmSelf: SwarmIdentity = {
  issuerId: 'iss-1',
  accountId: 'acc-1',
  networkId: 'net-1',
  appId: 'yuri',
  deviceId: 'dev-phone',
  instanceId: 'inst-phone',
};

const swarmSelfOtherIssuerSameAccount: SwarmIdentity = {
  issuerId: 'iss-2',
  accountId: 'acc-1',
  networkId: 'net-1',
  appId: 'yuri',
  deviceId: 'dev-phone',
  instanceId: 'inst-phone',
};

const connectedSwarm: SwarmStatus = {
  available: true,
  connected: true,
  accountState: 'active',
  self: swarmSelf,
  membershipEpoch: 2,
  devices: [
    { deviceId: 'dev-phone', name: 'iPhone', online: true, services: [] },
    { deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
  ],
  vpnFree: true,
};

const connectedOtherIssuerSameAccount: SwarmStatus = {
  ...connectedSwarm,
  self: swarmSelfOtherIssuerSameAccount,
};

const offlineAuthorizedSwarm: SwarmStatus = {
  available: true,
  connected: false,
  accountState: 'active',
  issuerId: 'iss-1',
  accountId: 'acc-1',
  networkId: 'net-1',
  deviceId: 'dev-phone',
  instanceId: 'inst-phone',
  devices: [],
  reason: 'network_offline',
  vpnFree: true,
};

const expectedFullKey = formatMobileSwarmIdentityKey(swarmSelf);
const expectedOtherIssuerKey = formatMobileSwarmIdentityKey(swarmSelfOtherIssuerSameAccount);

const revokedSwarm: SwarmStatus = {
  available: true,
  connected: false,
  accountState: 'revoked',
  devices: [],
  reason: 'revoked',
  vpnFree: true,
};

const unconfiguredSwarm: SwarmStatus = {
  available: true,
  connected: false,
  accountState: 'unconfigured',
  devices: [],
  reason: 'unconfigured',
  vpnFree: true,
};

const legacyConn: Connection = {
  id: 'host-legacy-1',
  url: 'https://relay.example.invalid/host-legacy-1',
  authorizationID: 'auth-legacy-1',
};

describe('mobile-swarm-home (clean Swarm-first architecture)', () => {
  it('fresh account: enters connected ProjectsHome directly on Swarm login without any legacy connection', () => {
    expect(isMobileSwarmConnected(connectedSwarm)).toBe(true);
    expect(isMobileSwarmSelected(connectedSwarm)).toBe(true);
    expect(resolveMobileSwarmIdentity(connectedSwarm)).toEqual(swarmSelf);
    expect(mobileSwarmAuthorizedAccountKey(connectedSwarm)).toBe(expectedFullKey);

    const phase = resolveMobileHomeSurfacePhase({
      connectionsReady: true,
      connection: null,
      connections: [],
      online: false,
      authExpired: false,
      relayAuthFailed: false,
      everConnectedForHost: false,
      recoveryElapsed: false,
      swarmStatus: connectedSwarm,
    });
    expect(phase).toEqual({ phase: 'connected' });
    expect(resolveMobileHomeShellKeys(null, connectedSwarm)).toEqual([`swarm:${expectedFullKey}`]);
    expect(isMobileHomeInteractive(null, connectedSwarm)).toBe(true);
  });

  it('isolates different issuers with identical accountId/networkId/deviceId/instanceId and different device/app identities', () => {
    expect(expectedFullKey).not.toBe(expectedOtherIssuerKey);
    expect(mobileSwarmAuthorizedAccountKey(connectedOtherIssuerSameAccount)).toBe(expectedOtherIssuerKey);
    expect(resolveMobileHomeShellKeys(null, connectedSwarm)).not.toEqual(
      resolveMobileHomeShellKeys(null, connectedOtherIssuerSameAccount),
    );
    const otherDevice: SwarmStatus = {
      ...connectedSwarm,
      self: { ...swarmSelf, deviceId: 'dev-phone-2', instanceId: 'inst-phone-2' },
    };
    const otherApp: SwarmStatus = {
      ...connectedSwarm,
      self: { ...swarmSelf, appId: 'yuri-beta' },
    };
    expect(resolveMobileHomeShellKeys(null, otherDevice)).not.toEqual(resolveMobileHomeShellKeys(null, connectedSwarm));
    expect(resolveMobileHomeShellKeys(null, otherApp)).not.toEqual(resolveMobileHomeShellKeys(null, connectedSwarm));
  });

  it('rejects incomplete offline identity missing issuerId or device/instance identity (never falls back to accountId:networkId)', () => {
    const missingIssuer: SwarmStatus = {
      available: true,
      connected: false,
      accountState: 'active',
      accountId: 'acc-1',
      networkId: 'net-1',
      deviceId: 'dev-phone',
      instanceId: 'inst-phone',
      devices: [],
      reason: 'network_offline',
      vpnFree: true,
    };
    expect(resolveMobileSwarmIdentity(missingIssuer)).toBeNull();
    expect(isMobileSwarmSelected(missingIssuer)).toBe(false);
    expect(resolveMobileHomeShellKeys(null, missingIssuer)).toEqual([]);
  });

  it('existing legacy connection does NOT mix or hijack shell key when Swarm is selected', () => {
    const phase = resolveMobileHomeSurfacePhase({
      connectionsReady: true,
      connection: legacyConn,
      connections: [legacyConn],
      online: true,
      authExpired: false,
      relayAuthFailed: false,
      everConnectedForHost: true,
      recoveryElapsed: false,
      swarmStatus: connectedSwarm,
    });
    expect(phase).toEqual({ phase: 'connected' });
    // Exclusively mounts Swarm account shell even when a legacy connection exists
    expect(resolveMobileHomeShellKeys(legacyConn, connectedSwarm)).toEqual([`swarm:${expectedFullKey}`]);
  });

  it('transient disconnect of same authorized Swarm account stays in Swarm mode without falling back to legacy pairing', () => {
    expect(isMobileSwarmConnected(offlineAuthorizedSwarm)).toBe(false);
    expect(isMobileSwarmSelected(offlineAuthorizedSwarm)).toBe(true);
    expect(isMobileSwarmRevokedOrSignedOut(offlineAuthorizedSwarm)).toBe(false);
    expect(mobileSwarmAuthorizedAccountKey(offlineAuthorizedSwarm)).toBe(expectedFullKey);

    // Without legacy connection: stays in connected Swarm shell (shows cached/offline), never bounces to welcome pairing
    expect(
      resolveMobileHomeSurfacePhase({
        connectionsReady: true,
        connection: null,
        connections: [],
        online: false,
        authExpired: false,
        relayAuthFailed: false,
        everConnectedForHost: false,
        recoveryElapsed: false,
        swarmStatus: offlineAuthorizedSwarm,
      }),
    ).toEqual({ phase: 'connected' });
    expect(resolveMobileHomeShellKeys(null, offlineAuthorizedSwarm)).toEqual([`swarm:${expectedFullKey}`]);

    // Even WITH an existing legacy connection, stays exclusively on Swarm shell key!
    expect(resolveMobileHomeShellKeys(legacyConn, offlineAuthorizedSwarm)).toEqual([`swarm:${expectedFullKey}`]);
  });

  it('revocation or sign-out exits Swarm mode cleanly and does NOT silently fall back to an old legacy connection', () => {
    expect(isMobileSwarmConnected(revokedSwarm)).toBe(false);
    expect(isMobileSwarmSelected(revokedSwarm)).toBe(false);
    expect(isMobileSwarmRevokedOrSignedOut(revokedSwarm)).toBe(true);

    const phase = resolveMobileHomeSurfacePhase({
      connectionsReady: true,
      connection: legacyConn,
      connections: [legacyConn],
      online: true,
      authExpired: false,
      relayAuthFailed: false,
      everConnectedForHost: true,
      recoveryElapsed: false,
      swarmStatus: revokedSwarm,
      previousSwarmSelected: true,
    });
    expect(phase).toEqual({ phase: 'welcome', hasSaved: false, latest: null });
    expect(resolveMobileHomeShellKeys(legacyConn, revokedSwarm, { previousSwarmSelected: true })).toEqual([]);
    expect(isMobileHomeInteractive(legacyConn, revokedSwarm, { previousSwarmSelected: true })).toBe(false);
  });

  it('preserves standalone non-Swarm local / SSH connection flow when Swarm is not selected', () => {
    expect(isMobileSwarmSelected(unconfiguredSwarm)).toBe(false);
    expect(
      resolveMobileHomeSurfacePhase({
        connectionsReady: true,
        connection: legacyConn,
        connections: [legacyConn],
        online: true,
        authExpired: false,
        relayAuthFailed: false,
        everConnectedForHost: true,
        recoveryElapsed: false,
        swarmStatus: unconfiguredSwarm,
      }),
    ).toEqual({ phase: 'connected' });
    expect(resolveMobileHomeShellKeys(legacyConn, unconfiguredSwarm)).toEqual([
      JSON.stringify([legacyConn.id, legacyConn.url, legacyConn.authorizationID]),
    ]);
    expect(isMobileHomeInteractive(legacyConn, unconfiguredSwarm)).toBe(true);
  });

  it('never fabricates connectivity while Swarm is pending approval or missing identity', () => {
    const pending: SwarmStatus = {
      available: true,
      connected: false,
      accountState: 'pending',
      pendingJoinRequestId: 'jr-1',
      devices: [],
      vpnFree: true,
    };
    const forged: SwarmStatus = {
      available: false,
      connected: true,
      self: swarmSelf,
      devices: [],
      vpnFree: true,
    };
    expect(isMobileSwarmSelected(pending)).toBe(false);
    expect(isMobileSwarmSelected(forged)).toBe(false);
    expect(resolveMobileHomeShellKeys(null, pending)).toEqual([]);
    expect(resolveMobileHomeShellKeys(null, forged)).toEqual([]);
  });
});
