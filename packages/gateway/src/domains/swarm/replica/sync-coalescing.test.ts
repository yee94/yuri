import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Caller, Handler, Identity, Network, Offer } from '../contracts.ts';
import {
  FOLIO_SERVICE_NAME,
  createReplica,
  defaultFolioLibraryFilename,
  type ReplicaInstance,
} from './index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELEASE_PLATFORM_KEY = `${
  process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform
}-${process.arch}`;
const EVIDENCE_FOLIO_ROOT = path.resolve(HERE, '../../../../../../../evidence/folio-release/unpacked');

function resolveCoalescingTestLibPath(): string | null {
  if (process.env.YURI_FOLIO_LIB_PATH !== undefined) {
    return process.env.YURI_FOLIO_LIB_PATH && existsSync(process.env.YURI_FOLIO_LIB_PATH)
      ? path.resolve(process.env.YURI_FOLIO_LIB_PATH)
      : null;
  }
  const filename = defaultFolioLibraryFilename();
  const platformKey = `${process.platform}-${process.arch}`;
  const candidates = [
    process.env.FOLIO_LIB_PATH,
    path.resolve(HERE, '../../../../native', platformKey, filename),
    path.resolve(EVIDENCE_FOLIO_ROOT, RELEASE_PLATFORM_KEY, 'lib', filename),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return path.resolve(c);
  }
  return null;
}

const TEST_FOLIO_LIB = resolveCoalescingTestLibPath();
const HAS_NATIVE_FOLIO = TEST_FOLIO_LIB !== null;

function makeIdentity(id: string): Identity {
  return {
    issuerId: 'issuer-coalesce',
    accountId: 'acct-coalesce',
    networkId: 'net-coalesce',
    appId: 'yuri',
    deviceId: `dev-${id}`,
    instanceId: `inst-${id}`,
  };
}

interface RecordedWireCall {
  readonly fromInstanceId: string;
  readonly toInstanceId: string;
  readonly pathname: string;
  readonly reqBytes: number;
  readonly resBytes: number;
  readonly status: number;
  readonly bodyText: string;
}

type WireInterceptor = (ctx: {
  fromInstanceId: string;
  toInstanceId: string;
  pathname: string;
  request: Request;
  proceed: () => Promise<Response>;
}) => Promise<Response>;

class InstrumentedSwarmBus {
  private readonly nodes = new Map<
    string,
    {
      identity: Identity;
      services: Map<string, { offer: Offer; handler: Handler }>;
    }
  >();
  private offerSeq = 0;
  readonly calls: RecordedWireCall[] = [];
  readonly activeCallsPerPair = new Map<string, number>();
  readonly maxConcurrentCallsPerPair = new Map<string, number>();
  interceptor: WireInterceptor | null = null;
  fixedOfferOverride = new Map<string, { id: string; revision: string }>();

  createNetwork(identity: Identity): Network {
    const existing = this.nodes.get(identity.instanceId);
    const entry = existing ?? {
      identity,
      services: new Map<string, { offer: Offer; handler: Handler }>(),
    };
    this.nodes.set(identity.instanceId, entry);

    return {
      self: identity,
      list: (service: string): readonly Offer[] => {
        const out: Offer[] = [];
        for (const node of this.nodes.values()) {
          const svc = node.services.get(service);
          if (svc) out.push(svc.offer);
        }
        return out;
      },
      publish: (service: string, metadata: Record<string, unknown>, handler: Handler): (() => void) => {
        const fixed = this.fixedOfferOverride.get(identity.instanceId);
        this.offerSeq += 1;
        const offer: Offer = {
          id: fixed?.id ?? `offer-${this.offerSeq}`,
          service,
          instanceId: identity.instanceId,
          deviceId: identity.deviceId,
          revision: fixed?.revision ?? String(this.offerSeq),
          expiresAt: Date.now() + 60 * 60 * 1000,
          metadata,
        };
        entry.services.set(service, { offer, handler });
        return () => {
          const cur = entry.services.get(service);
          if (cur && cur.handler === handler) {
            entry.services.delete(service);
          }
        };
      },
      request: async (offers: readonly Offer[], req: Request): Promise<Response> => {
        const targetOffer = offers[0];
        if (!targetOffer) {
          return new Response(JSON.stringify({ error: 'no_offer' }), { status: 503 });
        }
        const targetNode = this.nodes.get(targetOffer.instanceId);
        const svc = targetNode?.services.get(targetOffer.service);
        if (!targetNode || !svc) {
          return new Response(JSON.stringify({ error: 'not_found' }), { status: 503 });
        }

        const pathname = new URL(req.url).pathname;
        const bodyText = await req.clone().text();
        const reqBytes = Buffer.byteLength(bodyText, 'utf8');
        const pairKey = `${identity.instanceId}->${targetOffer.instanceId}`;

        const curActive = (this.activeCallsPerPair.get(pairKey) ?? 0) + 1;
        this.activeCallsPerPair.set(pairKey, curActive);
        this.maxConcurrentCallsPerPair.set(
          pairKey,
          Math.max(this.maxConcurrentCallsPerPair.get(pairKey) ?? 0, curActive),
        );

        const caller: Caller = {
          principal: identity,
          signal: req.signal,
        };

        const proceed = async (): Promise<Response> => {
          const forwardReq = new Request(req.url, {
            method: req.method,
            headers: req.headers,
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyText,
            signal: req.signal,
          });
          return await svc.handler(forwardReq, caller);
        };

        try {
          const res = this.interceptor
            ? await this.interceptor({
                fromInstanceId: identity.instanceId,
                toInstanceId: targetOffer.instanceId,
                pathname,
                request: req,
                proceed,
              })
            : await proceed();

          const resText = await res.clone().text();
          this.calls.push({
            fromInstanceId: identity.instanceId,
            toInstanceId: targetOffer.instanceId,
            pathname,
            reqBytes,
            resBytes: Buffer.byteLength(resText, 'utf8'),
            status: res.status,
            bodyText,
          });
          return res;
        } finally {
          this.activeCallsPerPair.set(pairKey, Math.max(0, (this.activeCallsPerPair.get(pairKey) ?? 1) - 1));
        }
      },
    };
  }

  resetStats(): void {
    this.calls.length = 0;
    this.maxConcurrentCallsPerPair.clear();
  }
}

const tempDirs: string[] = [];
const openReplicas: ReplicaInstance[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openReplicas.length > 0) {
    await openReplicas.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(!HAS_NATIVE_FOLIO)(
  'Swarm Replica defect-2: hello session reuse, per-peer coalescing, strict auth & mobile resilience',
  () => {
    it('skips redundant /v1/hello after initial pin on subsequent single-key mutations without adding protocol endpoints', async () => {
      const bus = new InstrumentedSwarmBus();
      const idA = makeIdentity('a');
      const idB = makeIdentity('b');
      const netA = bus.createNetwork(idA);
      const netB = bus.createNetwork(idB);

      const repA = await createReplica({
        network: netA,
        dataDir: makeTempDir('yuri-c-hello-a-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'catalog',
        syncIntervalMs: 0,
      });
      const repB = await createReplica({
        network: netB,
        dataDir: makeTempDir('yuri-c-hello-b-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'catalog',
        syncIntervalMs: 0,
      });
      openReplicas.push(repA, repB);

      // 1. Initial mutation + sync performs full /v1/hello + /v1/coverage + /v1/ops handshake
      await repA.write('catalog', [{ key: 'session/1', value: JSON.stringify({ title: 'Initial Title' }) }]);
      await repA.sync('catalog');
      expect(repB.get('catalog', 'session/1')).toEqual([JSON.stringify({ title: 'Initial Title' })]);

      const firstRoundCalls = bus.calls.filter((c) => c.fromInstanceId === idA.instanceId);
      const firstRoundHelloCount = firstRoundCalls.filter((c) => c.pathname === '/v1/hello').length;
      const firstRoundBytes = firstRoundCalls.reduce((sum, c) => sum + c.reqBytes + c.resBytes, 0);
      expect(firstRoundHelloCount).toBe(1);

      // Wait a tick for write-triggered scheduled push to settle before measuring subsequent rounds
      await new Promise((r) => setTimeout(r, 20));
      bus.resetStats();

      // 2. Three subsequent single-title mutations skip /v1/hello completely and cut wire bytes significantly
      for (let i = 1; i <= 3; i += 1) {
        bus.resetStats();
        const titleVal = JSON.stringify({ title: `Renamed Title #${i}` });
        await repA.write('catalog', [{ key: 'session/1', value: titleVal }]);
        await repA.sync('catalog');
        await new Promise((r) => setTimeout(r, 15));

        expect(repB.get('catalog', 'session/1')).toEqual([titleVal]);

        const roundCalls = bus.calls.filter((c) => c.fromInstanceId === idA.instanceId);
        // Only standard endpoints (no new protocol)
        for (const c of roundCalls) {
          expect(['/v1/hello', '/v1/coverage', '/v1/want', '/v1/ops']).toContain(c.pathname);
        }
        // Strictly 0 /v1/hello calls on pinned peer
        expect(roundCalls.filter((c) => c.pathname === '/v1/hello')).toHaveLength(0);
        // Only 1 /v1/ops push (no duplicate push between write auto-push and explicit sync)
        expect(roundCalls.filter((c) => c.pathname === '/v1/ops')).toHaveLength(1);
        const roundBytes = roundCalls.reduce((sum, c) => sum + c.reqBytes + c.resBytes, 0);
        expect(roundBytes).toBeLessThan(firstRoundBytes * 0.65);
      }
    });

    it('coalesces concurrent syncs to the same peer for the same mutation round into a single wire pass', async () => {
      const bus = new InstrumentedSwarmBus();
      const idA = makeIdentity('a');
      const idB = makeIdentity('b');
      const netA = bus.createNetwork(idA);
      const netB = bus.createNetwork(idB);

      const repA = await createReplica({
        network: netA,
        dataDir: makeTempDir('yuri-c-coal-a-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'catalog',
        syncIntervalMs: 0,
      });
      const repB = await createReplica({
        network: netB,
        dataDir: makeTempDir('yuri-c-coal-b-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'catalog',
        syncIntervalMs: 0,
      });
      openReplicas.push(repA, repB);

      // Establish initial hello pin
      await repA.sync('catalog');
      await new Promise((r) => setTimeout(r, 15));
      bus.resetStats();

      let coverageEntered!: () => void;
      let releaseCoverage!: () => void;
      const pCoverageEntered = new Promise<void>((r) => {
        coverageEntered = r;
      });
      const pReleaseCoverage = new Promise<void>((r) => {
        releaseCoverage = r;
      });
      let intercepted = false;

      bus.interceptor = async (ctx) => {
        if (!intercepted && ctx.fromInstanceId === idA.instanceId && ctx.pathname === '/v1/coverage') {
          intercepted = true;
          coverageEntered();
          await pReleaseCoverage;
        }
        return await ctx.proceed();
      };

      // Write triggers auto-push + 3 concurrent explicit syncs + catchUp all for the SAME mutation round
      await repA.write('catalog', [{ key: 'session/coalesce', value: 'v1' }]);
      const p1 = repA.sync('catalog');
      await pCoverageEntered;

      const p2 = repA.sync('catalog');
      const p3 = repA.sync('catalog');
      const p4 = repA.catchUp({ scopes: ['catalog'], deviceId: idB.deviceId });

      // Give microtasks & scheduled timer a chance to enter coalescing while in-flight
      await new Promise((r) => setTimeout(r, 15));
      releaseCoverage();

      const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
      await new Promise((r) => setTimeout(r, 20));
      bus.interceptor = null;

      expect(r1.peersSucceeded).toBe(1);
      expect(r2.peersSucceeded).toBe(1);
      expect(r3.peersSucceeded).toBe(1);
      expect(r4.complete).toBe(true);
      expect(repB.get('catalog', 'session/coalesce')).toEqual(['v1']);

      const callsAtoB = bus.calls.filter(
        (c) => c.fromInstanceId === idA.instanceId && c.toInstanceId === idB.instanceId,
      );
      expect(callsAtoB.filter((c) => c.pathname === '/v1/hello')).toHaveLength(0);
      expect(callsAtoB.filter((c) => c.pathname === '/v1/coverage')).toHaveLength(1);
      expect(callsAtoB.filter((c) => c.pathname === '/v1/ops')).toHaveLength(1);
      expect(bus.maxConcurrentCallsPerPair.get(`${idA.instanceId}->${idB.instanceId}`)).toBe(1);
    });

    it('never skips authorization when coalescing: unauthorized scope or dynamically revoked peer is rejected immediately', async () => {
      const bus = new InstrumentedSwarmBus();
      const idA = makeIdentity('a');
      const idB = makeIdentity('b');
      const netA = bus.createNetwork(idA);
      const netB = bus.createNetwork(idB);

      const allowedScopes = new Set<string>(['public']);
      const repA = await createReplica({
        network: netA,
        dataDir: makeTempDir('yuri-c-auth-a-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (p, s) => p.deviceId === idB.deviceId && allowedScopes.has(s),
        syncIntervalMs: 0,
      });
      const repB = await createReplica({
        network: netB,
        dataDir: makeTempDir('yuri-c-auth-b-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'public',
        syncIntervalMs: 0,
      });
      openReplicas.push(repA, repB);

      await repA.sync('public');
      await new Promise((r) => setTimeout(r, 15));
      bus.resetStats();

      let entered!: () => void;
      let release!: () => void;
      const pEntered = new Promise<void>((r) => {
        entered = r;
      });
      const pRelease = new Promise<void>((r) => {
        release = r;
      });

      bus.interceptor = async (ctx) => {
        if (ctx.fromInstanceId === idA.instanceId && ctx.pathname === '/v1/coverage') {
          entered();
          await pRelease;
        }
        return await ctx.proceed();
      };

      await repA.write('public', [{ key: 'p/1', value: 'pub-v1' }]);
      await repA.write('secret', [{ key: 's/1', value: 'top-secret' }]);

      const offerB = netA.list(FOLIO_SERVICE_NAME).find((o) => o.instanceId === idB.instanceId)!;
      const inFlightPublic = repA.syncWithOffer(offerB, 'public');
      await pEntered;

      // 1. Concurrent sync requesting unauthorized 'secret' must NOT piggyback on in-flight 'public'
      const secretAttempt = await repA.syncWithOffer(offerB, 'secret');
      expect(secretAttempt.skipped).toBe(true);
      expect(secretAttempt.ok).toBe(false);
      expect(secretAttempt.error).toBe('peer_unauthorized');

      // 2. Dynamically revoke B's 'public' access without even calling invalidatePeerAccess yet:
      //    a newly arriving concurrent sync for 'public' MUST still evaluate latest auth and fail closed immediately!
      allowedScopes.clear();
      const revokedJoiner = await repA.syncWithOffer(offerB, 'public');
      expect(revokedJoiner.skipped).toBe(true);
      expect(revokedJoiner.ok).toBe(false);
      expect(revokedJoiner.error).toBe('peer_unauthorized');

      release();
      await inFlightPublic;
      bus.interceptor = null;

      // Zero secret leakage on wire or peer B
      expect(repB.get('secret', 's/1')).toEqual([]);
      expect(bus.calls.some((c) => c.bodyText.includes('top-secret') || c.bodyText.includes('"secret"'))).toBe(false);
    });

    it('never drops new writes occurring while a sync is in flight, coalescing them into serialized follow-up without parallel streams', async () => {
      const bus = new InstrumentedSwarmBus();
      const idA = makeIdentity('a');
      const idB = makeIdentity('b');
      const netA = bus.createNetwork(idA);
      const netB = bus.createNetwork(idB);

      const repA = await createReplica({
        network: netA,
        dataDir: makeTempDir('yuri-c-new-a-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'catalog',
        syncIntervalMs: 0,
      });
      const repB = await createReplica({
        network: netB,
        dataDir: makeTempDir('yuri-c-new-b-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'catalog',
        syncIntervalMs: 0,
      });
      openReplicas.push(repA, repB);

      await repA.sync('catalog');
      await new Promise((r) => setTimeout(r, 15));
      bus.resetStats();

      let opsEntered!: () => void;
      let releaseOps!: () => void;
      const pOpsEntered = new Promise<void>((r) => {
        opsEntered = r;
      });
      const pReleaseOps = new Promise<void>((r) => {
        releaseOps = r;
      });
      let heldFirstOps = false;

      bus.interceptor = async (ctx) => {
        if (!heldFirstOps && ctx.fromInstanceId === idA.instanceId && ctx.pathname === '/v1/ops') {
          heldFirstOps = true;
          opsEntered();
          await pReleaseOps;
        }
        return await ctx.proceed();
      };

      // Write v1 and hold its /v1/ops in flight
      await repA.write('catalog', [{ key: 'k/1', value: 'v1' }]);
      const pFirst = repA.sync('catalog');
      await pOpsEntered;

      // While v1 is in flight, perform 3 new writes + concurrent sync() calls
      await repA.write('catalog', [{ key: 'k/2', value: 'v2' }]);
      await repA.write('catalog', [{ key: 'k/3', value: 'v3' }]);
      await repA.write('catalog', [{ key: 'k/4', value: 'v4' }]);
      const pWaiter1 = repA.sync('catalog');
      const pWaiter2 = repA.sync('catalog');

      await new Promise((r) => setTimeout(r, 15));
      releaseOps();

      const [rFirst, rW1, rW2] = await Promise.all([pFirst, pWaiter1, pWaiter2]);
      await new Promise((r) => setTimeout(r, 20));
      bus.interceptor = null;

      expect(rFirst.peersSucceeded).toBe(1);
      expect(rW1.peersSucceeded).toBe(1);
      expect(rW2.peersSucceeded).toBe(1);

      // Every single in-flight write converged cleanly to B (zero lost mutations)
      expect(repB.get('catalog', 'k/1')).toEqual(['v1']);
      expect(repB.get('catalog', 'k/2')).toEqual(['v2']);
      expect(repB.get('catalog', 'k/3')).toEqual(['v3']);
      expect(repB.get('catalog', 'k/4')).toEqual(['v4']);

      // Strictly serialized per peer (never concurrent parallel streams to same peer)
      expect(bus.maxConcurrentCallsPerPair.get(`${idA.instanceId}->${idB.instanceId}`)).toBe(1);
      // Zero redundant /v1/hello
      expect(bus.calls.filter((c) => c.pathname === '/v1/hello')).toHaveLength(0);
    });

    it('follows up after in-flight invalidation: aborts stale run, re-evaluates policy, converges still-allowed scopes, and skips if fully revoked', async () => {
      const bus = new InstrumentedSwarmBus();
      const idA = makeIdentity('a');
      const idB = makeIdentity('b');
      const netA = bus.createNetwork(idA);
      const netB = bus.createNetwork(idB);

      const allowedScopes = new Set<string>(['public', 'secret']);
      const repA = await createReplica({
        network: netA,
        dataDir: makeTempDir('yuri-c-inv-a-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (p, s) => p.deviceId === idB.deviceId && allowedScopes.has(s),
        syncIntervalMs: 0,
      });
      const repB = await createReplica({
        network: netB,
        dataDir: makeTempDir('yuri-c-inv-b-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'public' || s === 'secret',
        syncIntervalMs: 0,
      });
      openReplicas.push(repA, repB);

      // Pin initial hello
      await repA.sync();
      await new Promise((r) => setTimeout(r, 15));
      bus.resetStats();

      // Pause auto-push while staging test data so we control the exact in-flight window
      repA.setPaused(true);
      await repA.write('public', [{ key: 'pub/1', value: 'allowed-val' }]);
      await repA.write('secret', [{ key: 'sec/1', value: 'revoked-secret' }]);

      let entered!: () => void;
      let release!: () => void;
      const pEntered = new Promise<void>((r) => {
        entered = r;
      });
      const pRelease = new Promise<void>((r) => {
        release = r;
      });
      let intercepted = false;

      bus.interceptor = async (ctx) => {
        if (!intercepted && ctx.fromInstanceId === idA.instanceId && ctx.pathname === '/v1/coverage') {
          intercepted = true;
          entered();
          await new Promise<void>((resolve) => {
            pRelease.then(resolve);
            if (ctx.request.signal.aborted) resolve();
            else ctx.request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return await ctx.proceed();
      };

      repA.setPaused(false);
      // Wait for in-flight coverage to enter, then also join with an explicit syncWithOffer for 'public'
      await pEntered;
      const offerB = netA.list(FOLIO_SERVICE_NAME).find((o) => o.instanceId === idB.instanceId)!;
      const coalescedPublic = repA.syncWithOffer(offerB, 'public');

      // Mid-flight: tighten policy to revoke 'secret' while keeping 'public', and invalidate peer access
      allowedScopes.delete('secret');
      repA.invalidatePeerAccess(idB.deviceId);
      release();

      // Coalesced caller for 'public' MUST NOT return stale aborted result; it re-evaluates auth and follows up!
      const pubRes = await coalescedPublic;
      await new Promise((r) => setTimeout(r, 25));
      bus.interceptor = null;

      expect(pubRes.ok).toBe(true);
      expect(pubRes.aborted).toBeUndefined();
      expect(repB.get('public', 'pub/1')).toEqual(['allowed-val']);
      // 'secret' was strictly never leaked!
      expect(repB.get('secret', 'sec/1')).toEqual([]);
      expect(bus.calls.some((c) => c.bodyText.includes('revoked-secret'))).toBe(false);

      // Now test full revocation while a coalesced sync is waiting: must fail closed with zero follow-up packets
      bus.resetStats();
      let entered2!: () => void;
      let release2!: () => void;
      const pEntered2 = new Promise<void>((r) => {
        entered2 = r;
      });
      const pRelease2 = new Promise<void>((r) => {
        release2 = r;
      });
      let intercepted2 = false;
      bus.interceptor = async (ctx) => {
        if (!intercepted2 && ctx.fromInstanceId === idA.instanceId && ctx.pathname === '/v1/coverage') {
          intercepted2 = true;
          entered2();
          await new Promise<void>((resolve) => {
            pRelease2.then(resolve);
            if (ctx.request.signal.aborted) resolve();
            else ctx.request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return await ctx.proceed();
      };

      const pActive = repA.syncWithOffer(offerB, 'public');
      await pEntered2;
      const pCoalesced = repA.syncWithOffer(offerB, 'public');

      allowedScopes.clear();
      repA.invalidatePeerAccess(idB.deviceId);
      release2();

      const [resActive, resCoalesced] = await Promise.all([pActive, pCoalesced]);
      bus.interceptor = null;

      expect(resActive.aborted).toBe(true);
      expect(resActive.ok).toBe(false);
      expect(resCoalesced.skipped).toBe(true);
      expect(resCoalesced.ok).toBe(false);
      expect(resCoalesced.error).toBe('peer_unauthorized');
      // Only the single aborted /v1/coverage call happened; zero follow-up packets after revocation!
      expect(bus.calls.filter((c) => c.fromInstanceId === idA.instanceId)).toHaveLength(1);
    });

    it('transparently rebuilds /v1/hello when a 3rd node joins (3-hop attestation) or peer offer/pin state changes while keeping anti-spoofing intact', async () => {
      const bus = new InstrumentedSwarmBus();
      const idA = makeIdentity('a');
      const idB = makeIdentity('b');
      const idC = makeIdentity('c');
      const netA = bus.createNetwork(idA);
      const netB = bus.createNetwork(idB);
      const netC = bus.createNetwork(idC);

      // Pin A and B first (before C even exists). Both authorize 'usage'; A never talks directly to C.
      const repA = await createReplica({
        network: netA,
        dataDir: makeTempDir('yuri-c-3hop-a-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'usage',
        syncIntervalMs: 0,
      });
      const dirB = makeTempDir('yuri-c-3hop-b-');
      let repB = await createReplica({
        network: netB,
        dataDir: dirB,
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'usage',
        syncIntervalMs: 0,
      });
      openReplicas.push(repA, repB);

      await repA.write('usage', [{ key: 'u/a1', value: 'from-a' }]);
      await repA.sync('usage');
      expect(repB.get('usage', 'u/a1')).toEqual(['from-a']);

      // Now C joins and syncs ONLY with B (A has cached B's helloSession and has never heard of C)
      const repC = await createReplica({
        network: netC,
        dataDir: makeTempDir('yuri-c-3hop-c-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (p, s) => s === 'usage' && p.deviceId === idB.deviceId,
        syncIntervalMs: 0,
      });
      openReplicas.push(repC);

      await repC.write('usage', [{ key: 'u/c1', value: 'from-c-via-b' }]);
      await repC.sync('usage');
      expect(repB.get('usage', 'u/c1')).toEqual(['from-c-via-b']);

      // 1. A pulls from B while A's helloSession for B is cached:
      //    A encounters untrusted_issuer for C, automatically invalidates helloSession, re-runs /v1/hello to fetch B's attestation for C, and converges!
      bus.resetStats();
      const offerB = netA.list(FOLIO_SERVICE_NAME).find((o) => o.instanceId === idB.instanceId)!;
      const pullRes = await repA.syncWithOffer(offerB, 'usage');
      expect(pullRes.ok).toBe(true);
      expect(repA.get('usage', 'u/c1')).toEqual(['from-c-via-b']);
      expect(bus.calls.filter((c) => c.fromInstanceId === idA.instanceId && c.pathname === '/v1/hello')).toHaveLength(
        1,
      );

      // 2. Subsequent write from C pushed by B to A: B's pinnedKeysVersion updated when pinning C,
      //    and once synced, subsequent pushes skip /v1/hello again
      await repC.write('usage', [{ key: 'u/c2', value: 'from-c-2' }]);
      await repC.sync('usage');
      bus.resetStats();
      const pullRes2 = await repA.syncWithOffer(offerB, 'usage');
      expect(pullRes2.ok).toBe(true);
      expect(repA.get('usage', 'u/c2')).toEqual(['from-c-2']);
      expect(bus.calls.filter((c) => c.fromInstanceId === idA.instanceId && c.pathname === '/v1/hello')).toHaveLength(
        0,
      );

      // 3. Peer B restarts cleanly from its durable dirB (new offer revision, same cryptographic identity):
      //    A immediately detects the new offer revision and runs /v1/hello proactively without failing first
      await repB.close();
      openReplicas.splice(openReplicas.indexOf(repB), 1);
      repB = await createReplica({
        network: netB,
        dataDir: dirB,
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'usage',
        syncIntervalMs: 0,
      });
      openReplicas.push(repB);

      bus.resetStats();
      await repA.write('usage', [{ key: 'u/a2', value: 'after-b-restart' }]);
      const restartedOfferB = netA.list(FOLIO_SERVICE_NAME).find((o) => o.instanceId === idB.instanceId)!;
      expect(restartedOfferB.revision).not.toBe(offerB.revision);
      const recoverRes = await repA.syncWithOffer(restartedOfferB, 'usage');
      expect(recoverRes.ok).toBe(true);
      expect(repB.get('usage', 'u/a2')).toEqual(['after-b-restart']);
      expect(bus.calls.filter((c) => c.fromInstanceId === idA.instanceId && c.pathname === '/v1/hello')).toHaveLength(
        1,
      );

      // 4. Anti-spoofing preserved: if an impostor reuses B's deviceId/offer with a DIFFERENT Ed25519 key,
      //    even when reusing offer id/revision, A detects 403 untrusted_issuer -> re-runs /v1/hello -> rejects with key_mismatch!
      bus.fixedOfferOverride.set(idB.instanceId, { id: restartedOfferB.id, revision: restartedOfferB.revision });
      await repB.close();
      openReplicas.splice(openReplicas.indexOf(repB), 1);
      const impostorB = await createReplica({
        network: netB,
        dataDir: makeTempDir('yuri-c-3hop-b-impostor-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: (_p, s) => s === 'usage',
        syncIntervalMs: 0,
      });
      openReplicas.push(impostorB);

      await repA.write('usage', [{ key: 'u/a3', value: 'must-not-reach-impostor' }]);
      const impostorOfferB = netA.list(FOLIO_SERVICE_NAME).find((o) => o.instanceId === idB.instanceId)!;
      const spoofRes = await repA.syncWithOffer(impostorOfferB, 'usage');
      expect(spoofRes.ok).toBe(false);
      expect(spoofRes.error).toBe('key_mismatch');
      expect(impostorB.get('usage', 'u/a3')).toEqual([]);
    });

    it('batches multi-scope writes into a single /v1/coverage round and handles mobile pause/resume/onPeerOnline storm cleanly', async () => {
      const bus = new InstrumentedSwarmBus();
      const idMobile = makeIdentity('mobile');
      const idDesktop = makeIdentity('desktop');
      const netMobile = bus.createNetwork(idMobile);
      const netDesktop = bus.createNetwork(idDesktop);

      const repMobile = await createReplica({
        network: netMobile,
        dataDir: makeTempDir('yuri-c-mob-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: () => true,
        syncIntervalMs: 0,
      });
      const repDesktop = await createReplica({
        network: netDesktop,
        dataDir: makeTempDir('yuri-c-desk-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: () => true,
        syncIntervalMs: 0,
      });
      openReplicas.push(repMobile, repDesktop);

      // Initial handshake
      await repMobile.sync();
      await new Promise((r) => setTimeout(r, 15));
      bus.resetStats();

      // 1. Multi-scope writes in same event-loop turn coalesce into a SINGLE /v1/coverage stream (mobile radio friendly)
      const convergedMulti = new Promise<void>((resolve) => {
        const off = repMobile.onSync((summary) => {
          if (summary.pushedOps >= 3) {
            off();
            resolve();
          }
        });
      });
      await Promise.all([
        repMobile.write('scope-1', [{ key: 'a', value: '1' }]),
        repMobile.write('scope-2', [{ key: 'b', value: '2' }]),
        repMobile.write('scope-3', [{ key: 'c', value: '3' }]),
      ]);
      await convergedMulti;

      expect(repDesktop.get('scope-1', 'a')).toEqual(['1']);
      expect(repDesktop.get('scope-2', 'b')).toEqual(['2']);
      expect(repDesktop.get('scope-3', 'c')).toEqual(['3']);
      const multiCalls = bus.calls.filter((c) => c.fromInstanceId === idMobile.instanceId);
      expect(multiCalls.filter((c) => c.pathname === '/v1/hello')).toHaveLength(0);
      expect(multiCalls.filter((c) => c.pathname === '/v1/coverage')).toHaveLength(1);

      // 2. Mobile background pause -> offline writes on both sides -> foreground resume storm
      //    (setPaused(false) + onPeerOnline + catchUp + sync all firing together)
      repMobile.setPaused(true);
      bus.resetStats();

      await repMobile.write('scope-1', [{ key: 'mob-offline', value: 'yes' }]);
      await repDesktop.write('scope-2', [{ key: 'desk-offline', value: 'yes' }]);
      await new Promise((r) => setTimeout(r, 20));
      expect(bus.calls.filter((c) => c.fromInstanceId === idMobile.instanceId)).toHaveLength(0);

      const offerDesktop = netMobile
        .list(FOLIO_SERVICE_NAME)
        .find((o) => o.instanceId === idDesktop.instanceId)!;

      // Foreground burst: all lifecycle hooks fire concurrently
      repMobile.setPaused(false);
      const [onlineRes, catchUpRes, syncRes] = await Promise.all([
        repMobile.onPeerOnline(offerDesktop),
        repMobile.catchUp(),
        repMobile.sync(),
      ]);
      await new Promise((r) => setTimeout(r, 25));

      expect(onlineRes.complete).toBe(true);
      expect(catchUpRes.complete).toBe(true);
      expect(syncRes.peersSucceeded).toBe(1);
      expect(repDesktop.get('scope-1', 'mob-offline')).toEqual(['yes']);
      expect(repMobile.get('scope-2', 'desk-offline')).toEqual(['yes']);
      // Never opened parallel duplicate streams to the same peer during foreground resume storm
      expect(bus.maxConcurrentCallsPerPair.get(`${idMobile.instanceId}->${idDesktop.instanceId}`)).toBe(1);
      // No duplicate /v1/ops pushes
      expect(
        bus.calls.filter((c) => c.fromInstanceId === idMobile.instanceId && c.pathname === '/v1/ops'),
      ).toHaveLength(1);
    });

    it('merges distinct waiting scopes into a single serialized follow-up pass and recovers cleanly from transient mobile network failure', async () => {
      const bus = new InstrumentedSwarmBus();
      const idA = makeIdentity('a');
      const idB = makeIdentity('b');
      const netA = bus.createNetwork(idA);
      const netB = bus.createNetwork(idB);

      const repA = await createReplica({
        network: netA,
        dataDir: makeTempDir('yuri-c-merge-a-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: () => true,
        syncIntervalMs: 0,
      });
      const repB = await createReplica({
        network: netB,
        dataDir: makeTempDir('yuri-c-merge-b-'),
        folioLibPath: TEST_FOLIO_LIB!,
        authorizePeer: () => true,
        syncIntervalMs: 0,
      });
      openReplicas.push(repA, repB);

      await repA.sync();
      await new Promise((r) => setTimeout(r, 15));

      // Pause auto-push while staging writes across 3 distinct scopes
      repA.setPaused(true);
      await repA.write('s1', [{ key: 'k1', value: 'v1' }]);
      await repA.write('s2', [{ key: 'k2', value: 'v2' }]);
      await repA.write('s3', [{ key: 'k3', value: 'v3' }]);
      repA.setPaused(false);
      // Clear timer side effects by pausing/unpausing cleanly via explicit syncWithOffer test
      await repA.sync();
      expect(repB.get('s1', 'k1')).toEqual(['v1']);

      // Stage fresh mutations on s1, s2, s3 while holding s1's /v1/coverage in flight
      let s1Entered!: () => void;
      let releaseS1!: () => void;
      const pS1Entered = new Promise<void>((r) => {
        s1Entered = r;
      });
      const pReleaseS1 = new Promise<void>((r) => {
        releaseS1 = r;
      });
      let held = false;

      bus.resetStats();
      bus.interceptor = async (ctx) => {
        if (!held && ctx.fromInstanceId === idA.instanceId && ctx.pathname === '/v1/coverage') {
          held = true;
          s1Entered();
          await pReleaseS1;
        }
        return await ctx.proceed();
      };

      const offerB = netA.list(FOLIO_SERVICE_NAME).find((o) => o.instanceId === idB.instanceId)!;
      // Write s1 only via pause to avoid timer race, then unpause and start explicit syncWithOffer('s1')
      repA.setPaused(true);
      await repA.write('s1', [{ key: 'k1', value: 'v1-next' }]);
      await repA.write('s2', [{ key: 'k2', value: 'v2-next' }]);
      await repA.write('s3', [{ key: 'k3', value: 'v3-next' }]);

      // Re-enable without relying on timer: immediately start syncWithOffer('s1') which hits interceptor first
      repA.setPaused(false);
      const pS1 = repA.syncWithOffer(offerB, 's1');
      await pS1Entered;

      // While 's1' is in flight, queue distinct scopes 's2' and 's3' concurrently
      const pS2 = repA.syncWithOffer(offerB, 's2');
      const pS3 = repA.syncWithOffer(offerB, 's3');
      await new Promise((r) => setTimeout(r, 10));
      releaseS1();

      const [res1, res2, res3] = await Promise.all([pS1, pS2, pS3]);
      await new Promise((r) => setTimeout(r, 20));
      bus.interceptor = null;

      expect(res1.ok).toBe(true);
      expect(res2.ok).toBe(true);
      expect(res3.ok).toBe(true);
      expect(repB.get('s1', 'k1')).toEqual(['v1-next']);
      expect(repB.get('s2', 'k2')).toEqual(['v2-next']);
      expect(repB.get('s3', 'k3')).toEqual(['v3-next']);
      expect(bus.maxConcurrentCallsPerPair.get(`${idA.instanceId}->${idB.instanceId}`)).toBe(1);

      // Transient mobile network outage (503) invalidates cached helloSession and recovers cleanly on reconnect
      bus.resetStats();
      bus.interceptor = async (ctx) => {
        if (ctx.fromInstanceId === idA.instanceId) {
          return new Response(JSON.stringify({ code: 'relay_unreachable', error: 'offline' }), { status: 503 });
        }
        return await ctx.proceed();
      };
      await repA.write('s1', [{ key: 'k1', value: 'after-outage' }]);
      const failedSync = await repA.syncWithOffer(offerB, 's1');
      expect(failedSync.ok).toBe(false);
      expect(repB.get('s1', 'k1')).toEqual(['v1-next']);

      // Reconnect: helloSession was cleared on failure, so reconnect re-establishes /v1/hello and converges cleanly
      bus.interceptor = null;
      bus.resetStats();
      const reconnected = await repA.onPeerOnline(offerB, { scopes: ['s1'] });
      expect(reconnected.complete).toBe(true);
      expect(repB.get('s1', 'k1')).toEqual(['after-outage']);
      expect(bus.calls.filter((c) => c.fromInstanceId === idA.instanceId && c.pathname === '/v1/hello')).toHaveLength(
        1,
      );
    });
  },
);
