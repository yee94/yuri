import { describe, expect, it, vi } from 'vitest';
import {
  executeWithFailover,
  filterEligibleOffers,
  rankSwarmRoutes,
} from './swarm-selector';
import { SwarmError, type SwarmNetworkEnvironment, type SwarmOffer, type SwarmRoute } from './swarm-types';

const now = 1_700_000_000_000;

const makeOffer = (overrides: Partial<SwarmOffer> = {}): SwarmOffer => ({
  id: 'offer-1',
  service: 'catalog',
  instanceId: 'inst-a',
  deviceId: 'dev-a',
  revision: 'rev-1',
  expiresAt: now + 60_000,
  major: 1,
  features: ['page', 'watch'],
  metadata: {
    mirrorReady: true,
    coverage: { 'catalog/main': { a: 8, b: 6 } },
  },
  ...overrides,
});

const defaultEnv: SwarmNetworkEnvironment = {
  online: true,
  transportType: 'wifi',
  lanAllowed: true,
  relayAllowed: true,
  offlineDirectAllowed: true,
  externalVpnActive: false,
};

describe('swarm-selector (Y1/Y3/T4 filtering, ranking, failover)', () => {
  it('filters offers by service, expiry, major version, features, target instance, and coverage', () => {
    const offers: SwarmOffer[] = [
      makeOffer({ id: 'expired', instanceId: 'inst-expired', expiresAt: now - 1 }),
      makeOffer({ id: 'wrong-svc', instanceId: 'inst-svc', service: 'session' }),
      makeOffer({ id: 'wrong-major', instanceId: 'inst-major', major: 2 }),
      makeOffer({ id: 'missing-feat', instanceId: 'inst-feat', features: ['page'] }),
      makeOffer({
        id: 'incomparable',
        instanceId: 'inst-c',
        metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 7, b: 6 } } },
      }),
      makeOffer({
        id: 'ready',
        instanceId: 'inst-b',
        metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 8, b: 6 } } },
      }),
    ];

    const filtered = filterEligibleOffers(offers, {
      service: 'catalog',
      now,
      requiredMajor: 1,
      requiredFeatures: ['page', 'watch'],
      minimumCoverage: { 'catalog/main': { a: 8, b: 4 } },
    });

    expect(filtered.ready.map(o => o.instanceId)).toEqual(['inst-b']);
    expect(filtered.catchingUp.map(c => c.offer.instanceId)).toEqual(['inst-c']);
    expect(filtered.catchingUp[0]?.gaps).toEqual([{ scope: 'catalog/main', actor: 'a', from: 8, through: 8 }]);
  });

  it('does not keep a failing low-latency relay ahead of a healthy alternative on cellular', () => {
    const routes: SwarmRoute[] = ['fast', 'healthy'].map((id, i) => ({ offer: makeOffer({ id, instanceId: id }),
      path: 'relay', rttMs: i ? 30 : 2, failureRate: i ? 0 : 0.8, observedAt: now, expiresAt: now + 30000 }));
    expect(rankSwarmRoutes(routes, { now, affinityInstanceId: 'fast', env: { ...defaultEnv, transportType: 'cellular', lanAllowed: false } })
      .map(r => r.offer.id)).toEqual(['healthy', 'fast']);
  });

  it('ranks routes strictly by path tier (local > lan > ipv6 > udp > relay), then affinity within tier, then latency/failures/load/instanceId', () => {
    const routes: SwarmRoute[] = [
      { offer: makeOffer({ id: 'r-relay', instanceId: 'inst-relay' }), path: 'relay', rttMs: 5, observedAt: now, expiresAt: now + 30_000 },
      { offer: makeOffer({ id: 'r-udp', instanceId: 'inst-udp' }), path: 'udp', rttMs: 12, observedAt: now, expiresAt: now + 30_000 },
      { offer: makeOffer({ id: 'r-ipv6', instanceId: 'inst-ipv6' }), path: 'ipv6', rttMs: 15, observedAt: now, expiresAt: now + 30_000 },
      { offer: makeOffer({ id: 'r-lan-fast', instanceId: 'inst-lan-fast' }), path: 'lan', rttMs: 10, observedAt: now, expiresAt: now + 30_000 },
      { offer: makeOffer({ id: 'r-lan-affinity', instanceId: 'inst-lan-affinity' }), path: 'lan', rttMs: 18, failureRate: 0, observedAt: now, expiresAt: now + 30_000 },
      { offer: makeOffer({ id: 'r-local', instanceId: 'inst-local' }), path: 'local', rttMs: 1, observedAt: now, expiresAt: now + 30_000 },
    ];

    // Affinity cannot override local tier, but prefers healthy same-tier route
    const ranked = rankSwarmRoutes(routes, {
      now,
      env: defaultEnv,
      affinityInstanceId: 'inst-lan-affinity',
    });

    expect(ranked.map(r => r.offer.instanceId)).toEqual([
      'inst-local',
      'inst-lan-affinity',
      'inst-lan-fast',
      'inst-ipv6',
      'inst-udp',
      'inst-relay',
    ]);
  });

  it('excludes LAN routes when local network permission is denied and falls back to relay if allowed, or unavailable if blocked (S16/TN10)', () => {
    const routes: SwarmRoute[] = [
      { offer: makeOffer({ id: 'r-lan', instanceId: 'inst-a' }), path: 'lan', rttMs: 3, observedAt: now, expiresAt: now + 30_000 },
      { offer: makeOffer({ id: 'r-relay', instanceId: 'inst-b' }), path: 'relay', rttMs: 45, observedAt: now, expiresAt: now + 30_000 },
    ];

    const lanDenied = rankSwarmRoutes(routes, {
      now,
      env: { ...defaultEnv, lanAllowed: false, externalVpnActive: true },
    });
    expect(lanDenied.map(r => `${r.offer.instanceId}:${r.path}`)).toEqual(['inst-b:relay']);

    const bothBlocked = rankSwarmRoutes(routes, {
      now,
      env: { ...defaultEnv, lanAllowed: false, relayAllowed: false },
    });
    expect(bothBlocked).toEqual([]);
  });

  it('auto-fails over only on transportFailedBeforeDispatch, stops immediately on denied/revoked/cancelled/delivery_unknown', async () => {
    const routeA: SwarmRoute = { offer: makeOffer({ id: 'a', instanceId: 'inst-a' }), path: 'lan', observedAt: now, expiresAt: now + 30_000 };
    const routeB: SwarmRoute = { offer: makeOffer({ id: 'b', instanceId: 'inst-b' }), path: 'relay', observedAt: now, expiresAt: now + 30_000 };

    // 1) transportFailedBeforeDispatch -> automatically tries routeB
    const attempt1 = vi.fn(async (route: SwarmRoute) => {
      if (route.offer.instanceId === 'inst-a') throw new SwarmError('transportFailedBeforeDispatch', 'tcp reset before open');
      return { ok: true, servedBy: route.offer.instanceId };
    });
    const res = await executeWithFailover([routeA, routeB], attempt1);
    expect(res).toEqual({ ok: true, servedBy: 'inst-b' });
    expect(attempt1).toHaveBeenCalledTimes(2);

    // 2) denied -> stops immediately without trying routeB
    const attemptDenied = vi.fn(async () => {
      throw new SwarmError('denied', 'target denied');
    });
    await expect(executeWithFailover([routeA, routeB], attemptDenied)).rejects.toMatchObject({ code: 'denied' });
    expect(attemptDenied).toHaveBeenCalledTimes(1);

    // 3) revoked -> stops immediately without trying routeB
    const attemptRevoked = vi.fn(async () => {
      throw new SwarmError('revoked', 'device revoked');
    });
    await expect(executeWithFailover([routeA, routeB], attemptRevoked)).rejects.toMatchObject({ code: 'revoked' });
    expect(attemptRevoked).toHaveBeenCalledTimes(1);

    // 4) delivery_unknown -> stops immediately without retrying on routeB
    const attemptUnknown = vi.fn(async () => {
      throw new SwarmError('delivery_unknown', 'dropped after first write');
    });
    await expect(executeWithFailover([routeA, routeB], attemptUnknown)).rejects.toMatchObject({ code: 'delivery_unknown' });
    expect(attemptUnknown).toHaveBeenCalledTimes(1);

    // 5) empty routes -> throws unavailable
    await expect(executeWithFailover([], async () => 'never')).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('strictly requires metadata.mirrorReady === true for catalog offers without restricting session or workspace routing', () => {
    const catalogOffers: SwarmOffer[] = [
      makeOffer({ id: 'cat-missing', instanceId: 'inst-missing', metadata: { coverage: { 'catalog/main': { a: 9 } } } }),
      makeOffer({ id: 'cat-false', instanceId: 'inst-false', metadata: { mirrorReady: false, coverage: { 'catalog/main': { a: 9 } } } }),
      makeOffer({ id: 'cat-string', instanceId: 'inst-string', metadata: { mirrorReady: 'true', coverage: { 'catalog/main': { a: 9 } } } }),
      makeOffer({ id: 'cat-ready', instanceId: 'inst-ready', metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 9 } } } }),
    ];

    const filteredCatalog = filterEligibleOffers(catalogOffers, {
      service: 'catalog',
      now,
      requiredMajor: 1,
    });
    expect(filteredCatalog.ready.map(o => o.instanceId)).toEqual(['inst-ready']);
    expect(filteredCatalog.catchingUp).toEqual([]);

    const sessionOffers: SwarmOffer[] = [
      makeOffer({ id: 'sess-1', service: 'session', instanceId: 'inst-sess', metadata: {} }),
      makeOffer({ id: 'sess-2', service: 'session', instanceId: 'inst-sess-false', metadata: { mirrorReady: false } }),
    ];
    expect(filterEligibleOffers(sessionOffers, { service: 'session', now }).ready.map(o => o.instanceId)).toEqual([
      'inst-sess',
      'inst-sess-false',
    ]);

    const workspaceOffers: SwarmOffer[] = [
      makeOffer({ id: 'ws-1', service: 'workspace', instanceId: 'inst-ws', metadata: {} }),
    ];
    expect(filterEligibleOffers(workspaceOffers, { service: 'workspace', now }).ready.map(o => o.instanceId)).toEqual([
      'inst-ws',
    ]);
  });
});
