import { describe, expect, it } from 'vitest';
import type { Identity } from '../contracts.ts';
import { createOfferDirectory } from './directory.ts';
import type { TandemOffer, TandemOfferKey } from './sdk-types.ts';

const SELF: Identity = {
  issuerId: 'issuer-a',
  accountId: 'acc-1',
  networkId: 'net-1',
  appId: 'yuri',
  deviceId: 'dev-self',
  instanceId: 'inst-self',
};

function makeOffer(overrides: Omit<Partial<TandemOffer>, 'key'> & { key?: Partial<TandemOfferKey> } = {}): TandemOffer {
  const { key: keyOverrides, ...rest } = overrides;
  const key: TandemOfferKey = {
    issuerId: SELF.issuerId,
    accountId: SELF.accountId,
    networkId: SELF.networkId,
    appId: SELF.appId,
    deviceId: 'dev-b',
    instanceId: 'inst-b',
    service: 'catalog',
    offerId: 'offer-1',
    ...(keyOverrides ?? {}),
  };
  return {
    major: 1,
    features: [],
    membershipEpoch: 1,
    generation: 1,
    revision: 'rev-1',
    expiresAt: 10_000,
    opaqueMetadata: { role: 'full' },
    ...rest,
    key,
  };
}

describe('OfferDirectory (T3 directory protocol invariants)', () => {
  it('YR12 resolves the 20 eligible sources with linear identity reads even on a warm catalog', () => {
    let reads = 0;
    const directory = createOfferDirectory(SELF, { now: () => 1000 });
    const items = Array.from({ length: 20 }, (_, i) => {
      const item = makeOffer({ key: { deviceId: `node-${i}`, instanceId: `instance-${i}` } });
      return { ...item, get key() { reads++; return item.key; } };
    });
    directory.applyEvent('catalog', { type: 'snapshot', items, snapshotId: 'costs', next: null, cursor: 'c1' });
    const offers = directory.list('catalog');
    expect(offers).toHaveLength(20);
    reads = 0;
    for (const offer of offers) expect(directory.resolveEligibleOffer(offer).ok).toBe(true);
    expect(reads).toBeLessThanOrEqual(offers.length * 6);
  });

  it('swaps paginated snapshots atomically and preserves prior view when a paginated snapshot is interrupted', () => {
    const clock = 1_000;
    const dir = createOfferDirectory(SELF, { now: () => clock });

    const offer1 = makeOffer({ key: { deviceId: 'dev-b', instanceId: 'inst-b', offerId: 'o1' }, revision: 'r1' });
    dir.applyEvent('catalog', {
      type: 'snapshot',
      snapshotId: 'snap-1',
      items: [offer1],
      page: 0,
      next: null,
      cursor: 'c1',
    });
    expect(dir.list('catalog').map((o) => o.id)).toEqual(['o1']);

    // Start paginated snap-2 with page 0 (incomplete: next is 'p1')
    const offer2 = makeOffer({ key: { deviceId: 'dev-c', instanceId: 'inst-c', offerId: 'o2' }, revision: 'r2' });
    dir.applyEvent('catalog', {
      type: 'snapshot',
      snapshotId: 'snap-2',
      items: [offer2],
      page: 0,
      next: 'p1',
      cursor: 'c2-p0',
    });
    // View must STILL be snap-1 until snap-2 completes!
    expect(dir.list('catalog').map((o) => o.id)).toEqual(['o1']);

    // Interrupt snap-2 with stale disconnect: prior view MUST remain intact (no empty list synthesis!)
    dir.applyEvent('catalog', { type: 'stale', lastCursor: 'c1', reason: 'disconnected' });
    expect(dir.list('catalog').map((o) => o.id)).toEqual(['o1']);

    // Complete a fresh multi-page snap-3
    const offer3 = makeOffer({ key: { deviceId: 'dev-d', instanceId: 'inst-d', offerId: 'o3' }, revision: 'r3' });
    dir.applyEvent('catalog', {
      type: 'snapshot',
      snapshotId: 'snap-3',
      items: [offer2],
      page: 0,
      next: 'p1',
      cursor: 'c3-p0',
    });
    dir.applyEvent('catalog', {
      type: 'snapshot',
      snapshotId: 'snap-3',
      items: [offer3],
      page: 1,
      next: null,
      cursor: 'c3-p1',
    });
    expect(dir.list('catalog').map((o) => o.id)).toEqual(['o2', 'o3']);
  });

  it('prevents older generations from overwriting newer ones and prevents late announcements from resurrecting removed offers', () => {
    const dir = createOfferDirectory(SELF, { now: () => 1_000 });
    const gen2 = makeOffer({ generation: 2, revision: 'rev-2', opaqueMetadata: { v: 2 } });
    const gen1 = makeOffer({ generation: 1, revision: 'rev-1', opaqueMetadata: { v: 1 } });

    dir.applyEvent('catalog', {
      type: 'added',
      cursor: 'c2',
      key: gen2.key,
      generation: 2,
      revision: 'rev-2',
      offer: gen2,
    });
    // Reordered older gen 1 arrives late -> MUST be ignored
    dir.applyEvent('catalog', {
      type: 'changed',
      cursor: 'c1',
      key: gen1.key,
      generation: 1,
      revision: 'rev-1',
      offer: gen1,
    });
    expect(dir.list('catalog')[0]!.revision).toBe('rev-2');

    // Remove at gen 2 -> tombstone prevents gen 2 re-announcement from resurrecting
    dir.applyEvent('catalog', {
      type: 'removed',
      cursor: 'c3',
      key: gen2.key,
      generation: 2,
      revision: 'rev-2',
      reason: 'withdrawn',
    });
    expect(dir.list('catalog')).toHaveLength(0);

    // Late gen 2 add MUST NOT resurrect
    dir.applyEvent('catalog', {
      type: 'added',
      cursor: 'c4',
      key: gen2.key,
      generation: 2,
      revision: 'rev-2',
      offer: gen2,
    });
    expect(dir.list('catalog')).toHaveLength(0);

    // New publisher restart with gen 3 IS accepted
    const gen3 = makeOffer({ generation: 3, revision: 'rev-3' });
    dir.applyEvent('catalog', {
      type: 'added',
      cursor: 'c5',
      key: gen3.key,
      generation: 3,
      revision: 'rev-3',
      offer: gen3,
    });
    expect(dir.list('catalog').map((o) => o.revision)).toEqual(['rev-3']);
  });

  it('excludes expired offers, revoked devices, and cross-app or cross-account offers', () => {
    let clock = 1_000;
    const dir = createOfferDirectory(SELF, { now: () => clock });

    const validOffer = makeOffer({ key: { deviceId: 'dev-b', offerId: 'valid' }, expiresAt: 5_000 });
    const crossAppOffer = makeOffer({ key: { appId: 'other-app', deviceId: 'dev-x', offerId: 'cross-app' }, expiresAt: 9_000 });
    const crossAccountOffer = makeOffer({ key: { accountId: 'acc-evil', deviceId: 'dev-y', offerId: 'cross-acc' }, expiresAt: 9_000 });
    const revokedDeviceOffer = makeOffer({ key: { deviceId: 'dev-revoked', offerId: 'rev-dev' }, expiresAt: 9_000 });

    dir.applyEvent('catalog', {
      type: 'snapshot',
      snapshotId: 's1',
      items: [validOffer, crossAppOffer, crossAccountOffer, revokedDeviceOffer],
      next: null,
      cursor: 'c1',
    });

    // Cross-app & cross-account immediately rejected
    expect(dir.list('catalog').map((o) => o.id)).toEqual(['rev-dev', 'valid']);

    // Revoking dev-revoked immediately hides its offers
    dir.markDeviceRevoked('dev-revoked');
    expect(dir.list('catalog').map((o) => o.id)).toEqual(['valid']);

    // Advancing clock past expiresAt immediately hides expired offer
    clock = 5_000;
    expect(dir.list('catalog')).toHaveLength(0);
  });

  it('keeps previously observed offer revisions compatible across pure endpoint/lease renewals while rejecting business metadata changes or forged revisions as stale_offer', () => {
    const clock = 1_000;
    const dir = createOfferDirectory(SELF, { now: () => clock });

    const rev1 = makeOffer({
      key: { deviceId: 'dev-b', instanceId: 'inst-b', service: 'provider', offerId: 'off-1' },
      generation: 1,
      revision: '1',
      expiresAt: 60_000,
      opaqueMetadata: { bindingRevision: 'b1', role: 'direct' },
    });
    dir.applyEvent('provider', {
      type: 'snapshot',
      snapshotId: 's1',
      items: [rev1],
      next: null,
      cursor: 'c1',
    });
    const callerOffer1 = dir.list('provider')[0]!;

    // 1) Pure transport endpoint / lease renewal: generation & revision bump with IDENTICAL business metadata & features
    const rev2SameBiz = makeOffer({
      key: { deviceId: 'dev-b', instanceId: 'inst-b', service: 'provider', offerId: 'off-1' },
      generation: 2,
      revision: '2',
      expiresAt: 120_000,
      opaqueMetadata: { role: 'direct', bindingRevision: 'b1' }, // same canonical metadata, different key order
    });
    dir.applyEvent('provider', {
      type: 'snapshot',
      snapshotId: 's2',
      items: [rev2SameBiz],
      next: null,
      cursor: 'c2',
    });

    // Caller still holding rev '1' resolves cleanly to latest rev '2' (fresh endpoints/generation)
    const resolvedAfterRenewal = dir.resolveEligibleOffer(callerOffer1);
    expect(resolvedAfterRenewal.ok).toBe(true);
    if (resolvedAfterRenewal.ok) {
      expect(resolvedAfterRenewal.tandemOffer.revision).toBe('2');
      expect(resolvedAfterRenewal.tandemOffer.generation).toBe(2);
    }

    // Forged revision NEVER observed from directory MUST be rejected as stale_offer!
    const forged = dir.resolveEligibleOffer({ ...callerOffer1, revision: 'forged-999' });
    expect(forged).toEqual({ ok: false, reason: 'stale_offer' });

    // 2) Business metadata change (e.g. provider bindingRevision rotated) MUST invalidate old revisions -> stale_offer!
    const rev3ChangedBiz = makeOffer({
      key: { deviceId: 'dev-b', instanceId: 'inst-b', service: 'provider', offerId: 'off-1' },
      generation: 3,
      revision: '3',
      expiresAt: 180_000,
      opaqueMetadata: { bindingRevision: 'b2', role: 'direct' },
    });
    dir.applyEvent('provider', {
      type: 'snapshot',
      snapshotId: 's3',
      items: [rev3ChangedBiz],
      next: null,
      cursor: 'c3',
    });

    const staleAfterMetaChange = dir.resolveEligibleOffer(callerOffer1);
    expect(staleAfterMetaChange).toEqual({ ok: false, reason: 'stale_offer' });

    // Fresh caller with rev '3' succeeds
    const callerOffer3 = dir.list('provider')[0]!;
    expect(dir.resolveEligibleOffer(callerOffer3).ok).toBe(true);
  });
});
