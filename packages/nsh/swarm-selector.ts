import {
  isSwarmError,
  SwarmError,
  type SwarmCoverageVector,
  type SwarmNetworkEnvironment,
  type SwarmOffer,
  type SwarmRoute,
  type SwarmRoutePath,
  type SwarmScopeVectors,
} from './swarm-types';
import { checkScopeCoverage, type ScopeMissingRange } from './swarm-vector';

export type SwarmOfferFilterOptions = Readonly<{
  service: string;
  now?: number;
  requiredMajor?: number;
  requiredFeatures?: readonly string[];
  targetInstanceId?: string;
  targetDeviceId?: string;
  minimumCoverage?: SwarmScopeVectors;
  allowReadOnlyReplica?: boolean;
  /** Defaults to true for `service === 'catalog'`; false for non-catalog services (`session`, `workspace`, etc.). */
  requireMirrorReady?: boolean;
}>;

export type CatchingUpOffer = Readonly<{
  offer: SwarmOffer;
  missingScopes: readonly string[];
  gaps: readonly ScopeMissingRange[];
  comparable: boolean;
}>;

export type FilteredOffers = Readonly<{
  ready: readonly SwarmOffer[];
  catchingUp: readonly CatchingUpOffer[];
}>;

export type RankRoutesOptions = Readonly<{
  now?: number;
  env?: SwarmNetworkEnvironment;
  preferLocal?: boolean;
  preferDirect?: boolean;
  affinityInstanceId?: string;
  maxFailureRateForAffinity?: number;
}>;

const PATH_RANK: Readonly<Record<SwarmRoutePath, number>> = {
  local: 0,
  lan: 1,
  ipv6: 2,
  udp: 3,
  relay: 4,
};

function extractOfferCoverage(offer: SwarmOffer): SwarmScopeVectors | undefined {
  const raw = offer.metadata.coverage;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, SwarmCoverageVector> = {};
  for (const [scope, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const vec: Record<string, number> = {};
    for (const [actor, seq] of Object.entries(value as Record<string, unknown>)) {
      if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) {
        vec[actor] = seq;
      }
    }
    out[scope] = vec;
  }
  return out;
}

export function filterEligibleOffers(
  offers: readonly SwarmOffer[],
  options: SwarmOfferFilterOptions,
): FilteredOffers {
  const now = options.now ?? Date.now();
  const requireMirrorReady = options.requireMirrorReady ?? (options.service === 'catalog');
  const ready: SwarmOffer[] = [];
  const catchingUp: CatchingUpOffer[] = [];

  for (const offer of offers) {
    if (offer.service !== options.service) continue;
    if (offer.expiresAt <= now) continue;
    if (options.requiredMajor !== undefined && (offer.major ?? 1) !== options.requiredMajor) continue;
    if (options.targetInstanceId && offer.instanceId !== options.targetInstanceId) continue;
    if (options.targetDeviceId && offer.deviceId !== options.targetDeviceId) continue;
    if (options.requiredFeatures && options.requiredFeatures.length > 0) {
      const provided = new Set(offer.features ?? []);
      if (options.requiredFeatures.some(f => !provided.has(f))) continue;
    }
    if (options.allowReadOnlyReplica === false && offer.metadata.readOnly === true) continue;
    if (requireMirrorReady && offer.metadata.mirrorReady !== true) continue;

    if (options.minimumCoverage && Object.keys(options.minimumCoverage).length > 0) {
      const coverage = extractOfferCoverage(offer);
      const check = checkScopeCoverage(coverage, options.minimumCoverage);
      if (!check.covers) {
        catchingUp.push({
          offer,
          missingScopes: check.missingScopes,
          gaps: check.gaps,
          comparable: check.comparable,
        });
        continue;
      }
    }

    ready.push(offer);
  }

  return { ready, catchingUp };
}

function isRoutePermitted(route: SwarmRoute, env: SwarmNetworkEnvironment | undefined, now: number): boolean {
  if (route.expiresAt <= now || route.offer.expiresAt <= now) return false;
  if (!env) return true;
  if (route.path === 'local') return true;
  if (!env.online) {
    // Offline direct only allows LAN/IPv6 when explicitly permitted by policy and not local-network blocked.
    if (!env.offlineDirectAllowed) return false;
    if (route.path === 'lan') return env.lanAllowed;
    return route.path === 'ipv6';
  }
  if (route.path === 'lan' && !env.lanAllowed) return false;
  if (route.path === 'relay' && !env.relayAllowed) return false;
  return true;
}

export function rankSwarmRoutes(
  routes: readonly SwarmRoute[],
  options: RankRoutesOptions = {},
): readonly SwarmRoute[] {
  const now = options.now ?? Date.now();
  const preferLocal = options.preferLocal !== false;
  const preferDirect = options.preferDirect !== false;
  const maxAffinityFailure = options.maxFailureRateForAffinity ?? 0.25;

  const permitted = routes.filter(route => isRoutePermitted(route, options.env, now));

  const tierOf = (path: SwarmRoutePath): number => {
    if (!preferLocal && path === 'local') return PATH_RANK.lan;
    if (!preferDirect && path !== 'local' && path !== 'relay') return PATH_RANK.relay;
    return PATH_RANK[path];
  };

  return [...permitted].sort((a, b) => {
    const tierDiff = tierOf(a.path) - tierOf(b.path);
    if (tierDiff !== 0) return tierDiff;

    // A short RTT on the occasional successful dial must not mask repeated failures.
    const degraded = Number((a.failureRate ?? 0) > maxAffinityFailure) - Number((b.failureRate ?? 0) > maxAffinityFailure);
    if (degraded) return degraded;

    const aAffinity = Boolean(
      options.affinityInstanceId &&
      a.offer.instanceId === options.affinityInstanceId &&
      (a.failureRate ?? 0) <= maxAffinityFailure,
    );
    const bAffinity = Boolean(
      options.affinityInstanceId &&
      b.offer.instanceId === options.affinityInstanceId &&
      (b.failureRate ?? 0) <= maxAffinityFailure,
    );
    if (aAffinity !== bAffinity) return aAffinity ? -1 : 1;

    const rttDiff = (a.rttMs ?? Number.MAX_SAFE_INTEGER) - (b.rttMs ?? Number.MAX_SAFE_INTEGER);
    if (rttDiff !== 0) return rttDiff;

    const failDiff = (a.failureRate ?? 0) - (b.failureRate ?? 0);
    if (failDiff !== 0) return failDiff;

    const loadDiff = (a.load ?? 0) - (b.load ?? 0);
    if (loadDiff !== 0) return loadDiff;

    const instDiff = a.offer.instanceId.localeCompare(b.offer.instanceId);
    if (instDiff !== 0) return instDiff;
    return a.offer.id.localeCompare(b.offer.id);
  });
}

/**
 * T4 failover rule:
 * - Only `transportFailedBeforeDispatch` may automatically try the next ranked route.
 * - `denied`, `revoked`, `cancelled`, `delivery_unknown`, `stale_offer`, `unsupported`
 *   terminate immediately without silent cross-node failover.
 */
export async function executeWithFailover<T>(
  rankedRoutes: readonly SwarmRoute[],
  attempt: (route: SwarmRoute) => Promise<T>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  if (options?.signal?.aborted) {
    throw new SwarmError('cancelled', 'Operation aborted before dispatch');
  }
  if (rankedRoutes.length === 0) {
    throw new SwarmError('unavailable', 'No eligible routes available');
  }

  let lastTransportError: SwarmError | undefined;
  for (const route of rankedRoutes) {
    if (options?.signal?.aborted) {
      throw new SwarmError('cancelled', 'Operation aborted');
    }
    try {
      return await attempt(route);
    } catch (error) {
      if (isSwarmError(error)) {
        if (error.code === 'transportFailedBeforeDispatch') {
          lastTransportError = error;
          continue;
        }
        throw error;
      }
      throw error;
    }
  }

  throw lastTransportError ?? new SwarmError('unavailable', 'All candidate routes failed before dispatch');
}
