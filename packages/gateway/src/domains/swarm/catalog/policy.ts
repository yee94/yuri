import crypto from 'node:crypto';
import type { AgentHostAccess } from '../../remote-hosts/fleet-types.ts';
import type { Identity, Offer } from '../contracts.ts';
import {
  ALL_CATALOG_OPERATIONS,
  DEFAULT_PEER_OPERATIONS,
  SWARM_CATALOG_PROTOCOL_VERSION,
  type CatalogOperation,
  type DelegationHop,
  type OfferFilterInput,
  type PolicyCheckInput,
  type PolicyDecision,
  type VectorClock,
  type VectorOrder,
} from './types.ts';

/**
 * Derive an authoritative spaceId solely from transport-verified Identity.
 * Never accepts caller-supplied tenant or space claims from HTTP payload.
 */
export function deriveSpaceId(identity: Pick<Identity, 'issuerId' | 'accountId' | 'networkId' | 'appId'>): string {
  const canonical = JSON.stringify([
    identity.issuerId,
    identity.accountId,
    identity.networkId,
    identity.appId,
  ]);
  const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  return `space_${digest}`;
}

export function sameSpace(a: Identity, b: Identity): boolean {
  return (
    a.issuerId === b.issuerId &&
    a.accountId === b.accountId &&
    a.networkId === b.networkId &&
    a.appId === b.appId
  );
}

const FLEET_MIN_LEVEL: Partial<Record<CatalogOperation, AgentHostAccess>> = {
  'workspace.search': 'read-only',
  'workspace.read': 'read-only',
  'workspace.delegate': 'delegate',
  'workspace.full': 'full',
};

const FLEET_RANK: Record<AgentHostAccess, number> = {
  off: 0,
  'read-only': 1,
  delegate: 2,
  full: 3,
};

export function fleetAllows(access: AgentHostAccess, operation: CatalogOperation): boolean {
  const required = FLEET_MIN_LEVEL[operation];
  if (!required) return true;
  return FLEET_RANK[access] >= FLEET_RANK[required];
}

export interface DeviceGrantRecord {
  readonly deviceId: string;
  readonly operations: readonly CatalogOperation[];
  readonly projectIds?: readonly string[];
  readonly expiresAt?: number;
  readonly membershipEpoch: number;
  readonly policyRevision: number;
}

export interface PolicyStateSnapshot {
  readonly membershipEpoch: number;
  readonly policyRevision: number;
  readonly revokedDevices: ReadonlySet<string>;
  readonly grants: ReadonlyMap<string, DeviceGrantRecord>;
  readonly fleetAccessOverride?: AgentHostAccess;
}

export function evaluatePolicy(input: {
  readonly self: Identity;
  readonly caller: Identity;
  readonly operation: CatalogOperation;
  readonly resource?: { readonly projectId?: string; readonly locationId?: string; readonly sid?: string };
  readonly delegationChain?: readonly DelegationHop[];
  readonly grantMeta?: {
    readonly membershipEpoch?: number;
    readonly policyRevision?: number;
    readonly expiresAt?: number;
  };
  readonly fleetAccess: AgentHostAccess;
  readonly state: PolicyStateSnapshot;
  readonly now: number;
}): PolicyDecision {
  const { self, caller, operation, resource, delegationChain, grantMeta, fleetAccess, state, now } = input;

  if (!sameSpace(self, caller)) {
    return { allowed: false, code: 'forbidden_space', reason: 'Principal does not belong to this Yuri space' };
  }

  if (state.revokedDevices.has(caller.deviceId)) {
    return { allowed: false, code: 'device_revoked', reason: 'Caller device has been revoked' };
  }

  if (grantMeta) {
    if (typeof grantMeta.expiresAt === 'number' && grantMeta.expiresAt <= now) {
      return { allowed: false, code: 'grant_expired', reason: 'Caller grant has expired' };
    }
    if (typeof grantMeta.membershipEpoch === 'number' && grantMeta.membershipEpoch < state.membershipEpoch) {
      return { allowed: false, code: 'stale_membership_epoch', reason: 'Membership epoch has advanced' };
    }
    if (typeof grantMeta.policyRevision === 'number' && grantMeta.policyRevision < state.policyRevision) {
      return { allowed: false, code: 'stale_policy_revision', reason: 'Policy revision has advanced' };
    }
  }

  const effectiveFleet = state.fleetAccessOverride ?? fleetAccess;
  const isSelf = caller.deviceId === self.deviceId && caller.instanceId === self.instanceId;

  if (!isSelf && !fleetAllows(effectiveFleet, operation)) {
    return {
      allowed: false,
      code: 'fleet_access_denied',
      reason: `Fleet access level '${effectiveFleet}' denies '${operation}'`,
    };
  }

  // Determine base allowed operations for the caller
  let allowedOps: Set<CatalogOperation>;
  if (isSelf) {
    allowedOps = new Set(ALL_CATALOG_OPERATIONS);
  } else {
    if (operation === 'policy.admin') {
      return { allowed: false, code: 'policy_admin_local_only', reason: 'Policy administration requires local owner' };
    }
    const explicit = state.grants.get(caller.deviceId);
    if (explicit) {
      if (typeof explicit.expiresAt === 'number' && explicit.expiresAt <= now) {
        return { allowed: false, code: 'grant_expired', reason: 'Device grant expired' };
      }
      if (explicit.membershipEpoch < state.membershipEpoch) {
        return { allowed: false, code: 'stale_membership_epoch', reason: 'Device grant membership epoch is stale' };
      }
      if (explicit.projectIds && resource?.projectId && !explicit.projectIds.includes(resource.projectId)) {
        return { allowed: false, code: 'project_forbidden', reason: 'Device grant does not cover target project' };
      }
      allowedOps = new Set(explicit.operations);
    } else {
      allowedOps = new Set(DEFAULT_PEER_OPERATIONS);
    }
  }

  // Delegation chain preserves original caller and narrows per hop (intersection).
  if (delegationChain && delegationChain.length > 0) {
    for (const hop of delegationChain) {
      if (state.revokedDevices.has(hop.deviceId)) {
        return { allowed: false, code: 'delegator_revoked', reason: `Delegation hop '${hop.deviceId}' is revoked` };
      }
      if (typeof hop.expiresAt === 'number' && hop.expiresAt <= now) {
        return { allowed: false, code: 'delegation_expired', reason: 'Delegation hop expired' };
      }
      if (typeof hop.membershipEpoch === 'number' && hop.membershipEpoch < state.membershipEpoch) {
        return { allowed: false, code: 'stale_membership_epoch', reason: 'Delegation hop membership epoch is stale' };
      }
      if (typeof hop.policyRevision === 'number' && hop.policyRevision < state.policyRevision) {
        return { allowed: false, code: 'stale_policy_revision', reason: 'Delegation hop policy revision is stale' };
      }
      const hopOps = new Set(hop.operations);
      const explicitHop = state.grants.get(hop.deviceId);
      const effectiveHopOps = explicitHop
        ? new Set([...hopOps].filter((op) => explicitHop.operations.includes(op)))
        : hopOps;
      allowedOps = new Set([...allowedOps].filter((op) => effectiveHopOps.has(op)));
    }
  }

  if (!allowedOps.has(operation)) {
    return {
      allowed: false,
      code: 'operation_forbidden',
      reason: `Operation '${operation}' is not permitted for caller`,
    };
  }

  return { allowed: true };
}

/**
 * Partial-order comparison between two Folio version vectors.
 * Returns 'dominates' if a >= b on every actor and > on at least one,
 * 'equal' if identical, 'behind' if a <= b, 'concurrent' if incomparable.
 */
export function compareVectors(a: VectorClock, b: VectorClock): VectorOrder {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let aGreater = false;
  let bGreater = false;
  for (const key of keys) {
    const va = a[key] ?? 0;
    const vb = b[key] ?? 0;
    if (va > vb) aGreater = true;
    else if (vb > va) bGreater = true;
  }
  if (!aGreater && !bGreater) return 'equal';
  if (aGreater && !bGreater) return 'dominates';
  if (!aGreater && bGreater) return 'behind';
  return 'concurrent';
}

export function vectorSatisfies(candidate: VectorClock, required: VectorClock): boolean {
  const order = compareVectors(candidate, required);
  return order === 'equal' || order === 'dominates';
}

export function mergeVectors(a: VectorClock, b: VectorClock): VectorClock {
  const merged: Record<string, number> = { ...a };
  for (const [actor, seq] of Object.entries(b)) {
    merged[actor] = Math.max(merged[actor] ?? 0, seq);
  }
  return merged;
}

export function coverageSatisfies(
  candidateCoverage: Record<string, VectorClock> | undefined,
  minimumCoverage: Record<string, VectorClock> | undefined,
): { readonly ok: boolean; readonly missingScopes: readonly string[] } {
  if (!minimumCoverage || Object.keys(minimumCoverage).length === 0) {
    return { ok: true, missingScopes: [] };
  }
  const missing: string[] = [];
  for (const [scope, minVec] of Object.entries(minimumCoverage)) {
    const candVec = candidateCoverage?.[scope];
    if (!candVec || !vectorSatisfies(candVec, minVec)) {
      missing.push(scope);
    }
  }
  return { ok: missing.length === 0, missingScopes: missing };
}

export function filterOffers(input: OfferFilterInput): readonly Offer[] {
  const requiredVersion = input.requiredProtocolVersion ?? SWARM_CATALOG_PROTOCOL_VERSION;
  return input.offers.filter((offer) => {
    if (offer.expiresAt <= input.now) return false;
    if (input.excludeDeviceIds?.has(offer.deviceId)) return false;
    const meta = offer.metadata;
    if (input.targetDeviceId && offer.deviceId !== input.targetDeviceId) return false;
    if (input.targetInstanceId) {
      const offerGatewayId = typeof meta.gatewayId === 'string' ? meta.gatewayId : undefined;
      if (offer.instanceId !== input.targetInstanceId && offerGatewayId !== input.targetInstanceId) {
        return false;
      }
    }
    if (typeof meta.spaceId === 'string' && meta.spaceId !== input.spaceId) return false;
    if (typeof meta.protocolVersion === 'number' && meta.protocolVersion < requiredVersion) return false;
    if (input.requiredScope) {
      const scopes = Array.isArray(meta.scopes) ? meta.scopes : null;
      if (scopes && !scopes.includes(input.requiredScope)) return false;
    }
    if (input.minimumCoverage && Object.keys(input.minimumCoverage).length > 0) {
      const coverage = (meta.coverage && typeof meta.coverage === 'object'
        ? meta.coverage
        : undefined) as Record<string, VectorClock> | undefined;
      if (!coverageSatisfies(coverage, input.minimumCoverage).ok) return false;
    }
    return true;
  });
}

export async function runExternalPolicyCheck(
  authorize: ((check: PolicyCheckInput) => PolicyDecision | Promise<PolicyDecision>) | undefined,
  check: PolicyCheckInput,
): Promise<PolicyDecision> {
  if (!authorize) return { allowed: true };
  try {
    return await authorize(check);
  } catch {
    return { allowed: false, code: 'policy_hook_failed', reason: 'Authorization hook threw an error' };
  }
}
