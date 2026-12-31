import type { HomeSurfacePhase } from './mobile-init-model';
import type { SwarmIdentity, SwarmStatus } from './swarm-types';

const REVOKED_OR_SIGNED_OUT_STATES = new Set([
  'unconfigured',
  'unavailable',
  'signed_out',
  'rejected',
  'expired',
  'revoked',
]);

const REVOKED_OR_SIGNED_OUT_REASONS = new Set([
  'revoked',
  'signed_out',
  'denied',
  'rejected',
  'expired',
]);

function isCompleteIdentity(identity?: Partial<SwarmIdentity> | null): identity is SwarmIdentity {
  if (!identity) return false;
  return Boolean(
    identity.issuerId &&
    identity.accountId &&
    identity.networkId &&
    identity.appId &&
    identity.deviceId &&
    identity.instanceId,
  );
}

/**
 * Canonical full verified-identity key covering all 6 verified fields:
 * `issuerId`, `accountId`, `networkId`, `appId`, `deviceId`, and `instanceId`.
 * Prevents cross-issuer, same-account-name, or re-enrolled-device collisions.
 */
export function formatMobileSwarmIdentityKey(identity: SwarmIdentity): string {
  return [
    identity.issuerId,
    identity.accountId,
    identity.networkId,
    identity.appId,
    identity.deviceId,
    identity.instanceId,
  ]
    .map(part => encodeURIComponent(part))
    .join(':');
}

/**
 * Whether Swarm credentials have been revoked, signed out, rejected, expired, or unconfigured.
 * Any cached account state and drafts MUST be cleared/hidden immediately when this returns true.
 */
export function isMobileSwarmRevokedOrSignedOut(status?: SwarmStatus | null): boolean {
  if (!status) return false;
  if (status.accountState && REVOKED_OR_SIGNED_OUT_STATES.has(status.accountState)) return true;
  if (status.reason && REVOKED_OR_SIGNED_OUT_REASONS.has(status.reason)) return true;
  return false;
}

/**
 * Resolves the full verified `SwarmIdentity` from `SwarmStatus` when Swarm mode is authorized
 * (either online OR during a same-identity transient disconnect with `accountState === 'active'`).
 * Never falls back to an incomplete `accountId:networkId` tuple when `issuerId`, `deviceId`,
 * or `instanceId` is missing.
 */
export function resolveMobileSwarmIdentity(status?: SwarmStatus | null): SwarmIdentity | null {
  if (!status || !status.available || isMobileSwarmRevokedOrSignedOut(status)) return null;
  if (status.accountState === 'pending') return null;
  if (status.connected) {
    return isCompleteIdentity(status.self) ? status.self : null;
  }
  if (status.accountState === 'active') {
    if (isCompleteIdentity(status.self)) return status.self;
    const partialSelf = status.self as Partial<SwarmIdentity> | undefined;
    const issuerId = partialSelf?.issuerId || status.issuerId;
    const accountId = partialSelf?.accountId || status.accountId;
    const networkId = partialSelf?.networkId || status.networkId;
    const appId = partialSelf?.appId || 'yuri';
    const deviceId = partialSelf?.deviceId || status.deviceId;
    const instanceId = partialSelf?.instanceId || status.instanceId;
    if (issuerId && accountId && networkId && appId && deviceId && instanceId) {
      return { issuerId, accountId, networkId, appId, deviceId, instanceId };
    }
  }
  return null;
}

/**
 * Strictly verifies whether the mobile Y3 Swarm session is currently authenticated AND online.
 * Never fabricates connectivity when status is unavailable, signed out, pending, or missing identity.
 */
export function isMobileSwarmConnected(status?: SwarmStatus | null): boolean {
  if (!status || !status.available || !status.connected) return false;
  if (isMobileSwarmRevokedOrSignedOut(status)) return false;
  return isCompleteIdentity(status.self);
}

/**
 * Returns the full verified identity key when Swarm mode is selected — both while online
 * AND during transient disconnects where the exact same verified identity remains active.
 * Returns `null` when Swarm is unconfigured, pending, incomplete, signed out, expired, rejected, or revoked.
 */
export function mobileSwarmAuthorizedAccountKey(status?: SwarmStatus | null): string | null {
  const identity = resolveMobileSwarmIdentity(status);
  return identity ? formatMobileSwarmIdentityKey(identity) : null;
}

/**
 * Whether Swarm mode is currently selected/authorized on this mobile client.
 * When true, mobile UI uses ONLY the authenticated Swarm catalog/session stack:
 * - Zero legacy `/api/hosts` calls
 * - Zero mixing with legacy Host projects or sessions
 * - On disconnect, preserves same-identity authorized cache or explicit offline state without
 *   auto-falling back to legacy pairing.
 * When false, standalone non-Swarm local and SSH entry points remain untouched.
 */
export function isMobileSwarmSelected(status?: SwarmStatus | null): boolean {
  return resolveMobileSwarmIdentity(status) !== null;
}

/** Wait for initialization before showing either the account or its projects. */
export function resolveMobileHomeSurfacePhase(input: {
  connectionsReady: boolean;
  swarmStatus?: SwarmStatus | null;
}): HomeSurfacePhase {
  if (!input.connectionsReady) return { phase: 'splash', connectingLabel: null, recovery: 'none' };
  if (isMobileSwarmSelected(input.swarmStatus)) {
    return { phase: 'connected' };
  }
  return { phase: 'welcome', hasSaved: false, latest: null };
}

/** Only a live or authorized offline Tandem identity owns the mobile shell. */
export function resolveMobileHomeShellKeys(
  status?: SwarmStatus | null,
): readonly string[] {
  const swarmIdentityKey = mobileSwarmAuthorizedAccountKey(status);
  if (swarmIdentityKey) {
    return [`swarm:${swarmIdentityKey}`];
  }
  return [];
}

/**
 * Whether global Home shortcuts (`mod+p`, `mod+b`) and connected chrome are interactive.
 */
export function isMobileHomeInteractive(
  status?: SwarmStatus | null,
): boolean {
  return isMobileSwarmSelected(status);
}
