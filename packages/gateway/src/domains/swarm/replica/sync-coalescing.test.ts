import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Caller, Handler, Identity, Network, Offer } from '../contracts.ts';
import {
  FOLIO_SERVICE_NAME,
  createReplica,
  defaultFolioLibraryFilename,
  loadFolioEngine,
  type CreateReplicaOptions,
  type ReplicaDiagnostic,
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
      request: async (offers: readonly Offer[], req: Request, onRoute?: (transport: 'direct', streamId?: string) => void): Promise<Response> => {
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
        onRoute?.('direct', `test-stream-${targetOffer.instanceId}`);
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
  vi.useRealTimers();
  while (openReplicas.length > 0) {
    await openReplicas.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function openNode(bus: InstrumentedSwarmBus, name: string, options: Partial<CreateReplicaOptions> = {}) {
  const network = bus.createNetwork(makeIdentity(name));
  const dataDir = makeTempDir('yuri-temporal-');
  const replica = await createReplica({
    network, dataDir, folioLibPath: TEST_FOLIO_LIB!, syncIntervalMs: 0,
    authorizePeer: () => true, ...options,
  });
  openReplicas.push(replica);
  return { replica, network, dataDir };
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function checkpointPeers(bus: InstrumentedSwarmBus) {
  const author = await openNode(bus, 'author');
  const left = await openNode(bus, 'left'), right = await openNode(bus, 'right');
  const origin = author.network.list(FOLIO_SERVICE_NAME).find(o => o.instanceId === 'inst-author')!;
  author.network.list = left.network.list = right.network.list = () => [];
  await author.replica.write('P', [{ key: 'doc', value: 'x'.repeat(1024) }, { key: 'deleted', value: null }]);
  const bundle = await author.replica.exportCheckpoint('P', { chunkBytes: 256 });
  for (const peer of [left, right]) {
    await peer.replica.syncWithOffer(origin, 'bootstrap');
    await peer.replica.installCheckpoint('P', bundle.manifest, bundle.parts);
  }
  await author.replica.close();
  bus.resetStats();
  return { left, right, bundle };
}

const plannerSupported = TEST_FOLIO_LIB && process.env.YURI_FOLIO_SDK_PATH &&
  (await loadFolioEngine({ folioLibPath: TEST_FOLIO_LIB, folioSdkPath: process.env.YURI_FOLIO_SDK_PATH })).info.hasPlanner;

describe.skipIf(!plannerSupported)('Folio 007 native planner', () => {
  it('YR06 warm independent edits commit and acknowledge the fast source before the slow source returns', async () => {
    const bus = new InstrumentedSwarmBus();
    const { replica: reader } = await openNode(bus, 'reader');
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    await a.replica.write('usage', [{ key: 'a', value: 'cold' }]);
    await b.replica.write('catalog', [{ key: 'b', value: 'cold' }]);
    await reader.sync();
    await a.replica.write('usage', [{ key: 'a', value: 'warm' }]);
    await b.replica.write('catalog', [{ key: 'b', value: 'warm' }]);
    bus.resetStats();
    const slow = barrier(), fast = barrier();
    const diagnostics: ReplicaDiagnostic[] = [];
    reader.onDiagnostic?.(event => {
      diagnostics.push(event);
      if (event.phase === 'applied' && event.sourceDeviceId === 'dev-b') fast.release();
    });
    bus.interceptor = async ctx => {
      if (ctx.toInstanceId === 'inst-a' && ctx.pathname === '/v1/want') await slow.wait;
      return ctx.proceed();
    };
    vi.useFakeTimers();
    const run = reader.sync();
    try {
      await Promise.race([fast.wait, run]);
      expect(reader.get('usage', 'a')).toEqual(['cold']);
      expect(reader.get('catalog', 'b')).toEqual(['warm']);
      vi.advanceTimersByTime(0);
      for (let step = 0; step < 128; step++) await Promise.resolve();
      expect(bus.calls.filter(c => c.pathname === '/v1/applied').map(c => c.toInstanceId)).toEqual(['inst-b']);
      expect(diagnostics.find(e => e.phase === 'applied')?.streamId).toBe('test-stream-inst-b');
    } finally { slow.release(); }
    expect((await run).peersSucceeded).toBe(2);
    expect(bus.calls).toHaveLength(7);
    expect(bus.calls.filter(c => c.pathname === '/v1/ops' && JSON.parse(c.bodyText).pullReceipt).map(c => c.toInstanceId)).toEqual(['inst-a']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('YR11 full sync uses standalone identity and receipts when the peer lacks inlineSync', async () => {
    const bus = new InstrumentedSwarmBus();
    const { replica: reader, network } = await openNode(bus, 'reader');
    const list = network.list;
    network.list = service => list(service).map(o => ({ ...o, metadata: { ...o.metadata, inlineSync: undefined } }));
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    await a.replica.write('usage', [{ key: 'a', value: 'a' }]);
    await b.replica.write('catalog', [{ key: 'b', value: 'b' }]);
    expect((await reader.sync()).pulledOps).toBe(2);
    expect(bus.calls.filter(c => c.pathname === '/v1/hello')).toHaveLength(2);
    expect(bus.calls.filter(c => c.pathname === '/v1/applied')).toHaveLength(2);
    expect(bus.calls.filter(c => c.pathname === '/v1/coverage').every(c => !JSON.parse(c.bodyText).identity)).toBe(true);
  });

  for (const multiSource of [false, true]) it(`YR05 full sync of two independent edits fits the original seven-request budget cold and warm, multiSource=${multiSource}`, async () => {
    const bus = new InstrumentedSwarmBus();
    const { replica: reader } = await openNode(bus, 'reader', { multiSource, folioSdkPath: process.env.YURI_FOLIO_SDK_PATH });
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    const phases: string[][] = [];
    for (const phase of ['cold', 'warm']) {
      await a.replica.write('usage', [{ key: 'a', value: phase }]);
      await b.replica.write('catalog', [{ key: 'b', value: phase }]);
      bus.resetStats();
      const summary = await reader.sync();
      expect(summary.peersSucceeded).toBe(2);
      expect(summary.pulledOps).toBe(2);
      expect(reader.get('usage', 'a')).toEqual([phase]);
      expect(reader.get('catalog', 'b')).toEqual([phase]);
      phases.push(bus.calls.map(c => `${c.toInstanceId.slice(-1)}:${c.pathname.slice(4)}:${c.status}`));
      if (multiSource) {
        const receipts: string[] = [];
        let attached = 0;
        for (const call of bus.calls) {
          const body = JSON.parse(call.bodyText);
          const destination = call.toInstanceId.replace('inst-', 'dev-');
          const subjects = (body.identity?.attestations ?? []).map((a: { subjectDeviceId: string }) => a.subjectDeviceId);
          expect(subjects).not.toContain(destination);
          const receipt = call.pathname === '/v1/applied' ? body : body.pullReceipt;
          if (body.pullReceipt) attached++;
          if (receipt) {
            const scope = call.toInstanceId === 'inst-a' ? 'usage' : 'catalog';
            expect(receipt.scope).toBe(scope);
            expect(receipt.vector).toEqual(reader.vector(scope));
            receipts.push(call.toInstanceId);
          }
        }
        expect(receipts.sort()).toEqual(['inst-a', 'inst-b']);
        if (phase === 'warm') expect(attached).toBe(2);
      }
    }
    expect(phases.map(row => row.length <= 7), JSON.stringify(phases)).toEqual([true, true]);
    // Sequential discovery visits A before discovering B's new tail. The parallel round covers both.
    expect(a.replica.get('catalog', 'b')).toEqual([multiSource ? 'warm' : 'cold']);
    expect(b.replica.get('usage', 'a')).toEqual(['warm']);
    if (multiSource) expect(phases.flat().some(request => request.endsWith(':403'))).toBe(false);
  });

  it('YR06 sources sharing the same egress budget never have concurrent wantPart reads', async () => {
    const bus = new InstrumentedSwarmBus();
    await checkpointPeers(bus);
    const { network, replica } = await openNode(bus, 'reader');
    network.estimate = offers => offers.map(o => ({ instanceId: o.instanceId, sharedBudgetRef: 'uplink' }));
    let active = 0, peak = 0;
    bus.interceptor = async ctx => {
      if (ctx.pathname !== '/v1/wantPart') return ctx.proceed();
      peak = Math.max(peak, ++active);
      try { return await ctx.proceed(); } finally { active--; }
    };
    expect((await replica.catchUp({ scopes: ['P'] })).complete).toBe(true);
    expect(peak).toBe(1);
  });

  it('YR11 a write-only source cannot redistribute another author’s checkpoint without forward permission', async () => {
    const bus = new InstrumentedSwarmBus();
    const { right } = await checkpointPeers(bus);
    await right.replica.close();
    const { replica: reader } = await openNode(bus, 'reader', {
      authorizePeer: (peer, _scope, op) => peer.deviceId !== 'dev-left' || op !== 'forward',
    });
    expect((await reader.catchUp({ scopes: ['P'] })).complete).toBe(false);
    expect(reader.vector('P')).toEqual({});
    expect(bus.calls.filter(c => c.pathname === '/v1/wantPart')).toHaveLength(0);
  });

  it('YR06 partRead/1 rejects a corrupt source and reassigns just the affected part, with bounded byte ranges', async () => {
    const bus = new InstrumentedSwarmBus();
    const { bundle } = await checkpointPeers(bus);
    const { replica: reader } = await openNode(bus, 'reader', { maxBatchBytes: 128, folioSdkPath: process.env.YURI_FOLIO_SDK_PATH });
    const bad = bundle.manifest.parts[0]!.partId;
    bus.interceptor = async ctx => {
      const res = await ctx.proceed();
      if (ctx.pathname !== '/v1/wantPart' || ctx.toInstanceId !== 'inst-left') return res;
      const data = await res.json() as { partId: string; bytes: string };
      return Response.json(data.partId === bad ? { ...data, bytes: Buffer.alloc(128).toString('base64') } : data);
    };
    const result = await reader.catchUp({ scopes: ['P'] });
    expect(result.complete).toBe(true);
    const parts = bus.calls.filter(c => c.pathname === '/v1/wantPart').map(c => ({ ...JSON.parse(c.bodyText), source: c.toInstanceId }));
    expect(parts.every(part => part.byteBudget <= 128)).toBe(true);
    expect(parts.filter(part => part.partId === bad && part.offset === 0).map(part => part.source)).toEqual(['inst-left', 'inst-right']);
    expect(parts.filter(part => part.partId !== bad && part.offset === 0)).toHaveLength(bundle.manifest.parts.length - 1);
    expect(reader.get('P', 'doc')).toEqual(['x'.repeat(1024)]);
  });

  it('YR05 an already known branch one edit behind uses one incremental read with no extra control frames', async () => {
    const bus = new InstrumentedSwarmBus();
    const left = await openNode(bus, 'left'), right = await openNode(bus, 'right');
    const offer = left.network.list(FOLIO_SERVICE_NAME).find(o => o.instanceId === 'inst-left')!;
    left.network.list = right.network.list = () => [];
    const { replica: reader } = await openNode(bus, 'reader');
    await left.replica.write('P', [{ key: 'title', value: 'first' }]);
    await right.replica.syncWithOffer(offer, 'P');
    await reader.sync('P');
    await reader.sync('P');
    await left.replica.write('P', [{ key: 'title', value: 'renamed' }]);
    await right.replica.syncWithOffer(offer, 'P');
    bus.resetStats();
    expect((await reader.sync('P')).pulledOps).toBe(1);
    expect(reader.get('P', 'title')).toEqual(['renamed']);
    expect(bus.calls.map(c => c.pathname).sort()).toEqual(['/v1/coverage', '/v1/coverage', '/v1/want']);
  });

  it('YR11 old offer never receives partRead negotiation or wantPart, another capable peer repairs the gap', async () => {
    const bus = new InstrumentedSwarmBus();
    const { left } = await checkpointPeers(bus);
    const { replica: reader, network } = await openNode(bus, 'reader');
    const list = network.list;
    network.list = service => list(service).map(o => o.instanceId === 'inst-left'
      ? { ...o, metadata: { ...o.metadata, partRead: undefined } } : o);
    const old = network.list(FOLIO_SERVICE_NAME).find(o => o.instanceId === 'inst-left')!;
    const result = await reader.syncWithOffer(old, 'P');
    expect(result.ok).toBe(false);
    expect(result.gaps).toHaveLength(1);
    expect(reader.vector('P')).toEqual({});
    expect(bus.calls.some(c => c.pathname === '/v1/wantPart' || c.bodyText.includes('partRead/1'))).toBe(false);
    expect((await reader.catchUp({ scopes: ['P'] })).complete).toBe(true);
    expect(reader.vector('P')).toEqual(left.replica.vector('P'));
    expect(new Set(bus.calls.filter(c => c.pathname === '/v1/wantPart').map(c => c.toInstanceId))).toEqual(new Set(['inst-right']));
  });

  it('YR11 verified parts resume across restart while a corrupt final part and a mixed manifest never replace the view', async () => {
    const bus = new InstrumentedSwarmBus();
    const { bundle, right } = await checkpointPeers(bus);
    await right.replica.close();
    const { replica: reader, dataDir } = await openNode(bus, 'reader');
    const last = bundle.manifest.parts.at(-1)!.partId;
    const first = bundle.manifest.parts[0]!.partId;
    let mixed = true;
    bus.interceptor = async ctx => {
      const res = await ctx.proceed();
      if (ctx.pathname !== '/v1/wantPart') return res;
      const data = await res.json() as { partId: string; bytes: string };
      if (mixed) return Response.json({ ...data, manifestDigest: '0'.repeat(64) });
      if (data.partId === last) return Response.json({ ...data, bytes: Buffer.alloc(Buffer.from(data.bytes, 'base64').length).toString('base64') });
      return Response.json(data);
    };
    expect((await reader.catchUp({ scopes: ['P'] })).complete).toBe(false);
    expect(reader.vector('P')).toEqual({});
    mixed = false;
    bus.resetStats();
    expect((await reader.catchUp({ scopes: ['P'] })).complete).toBe(false);
    expect(reader.vector('P')).toEqual({});
    expect(bus.calls.some(c => c.pathname === '/v1/wantPart' && JSON.parse(c.bodyText).partId === first)).toBe(true);
    await reader.close();
    bus.resetStats();
    bus.interceptor = null;
    const recovered = await openNode(bus, 'reader', { dataDir, folioSdkPath: process.env.YURI_FOLIO_SDK_PATH });
    expect((await recovered.replica.catchUp({ scopes: ['P'] })).complete).toBe(true);
    expect(bus.calls.filter(c => c.pathname === '/v1/wantPart').map(c => JSON.parse(c.bodyText).partId)).toEqual([last]);
    expect(recovered.replica.get('P', 'deleted')).toEqual([null]);
  });

  it('YR11 checkpoint authorization is mandatory and revocation before installation prevents the swap', async () => {
    const bus = new InstrumentedSwarmBus();
    const { right } = await checkpointPeers(bus);
    await right.replica.close();
    let allow = false;
    const { replica: reader } = await openNode(bus, 'reader', { authorizePeer: (_p, _s, op) => op !== 'checkpoint' || allow });
    expect((await reader.catchUp({ scopes: ['P'] })).complete).toBe(false);
    expect(bus.calls.some(c => c.pathname === '/v1/wantPart' || c.pathname === '/v1/manifest')).toBe(false);
    allow = true;
    let revoked = false;
    bus.interceptor = async ctx => {
      const response = await ctx.proceed();
      if (ctx.pathname === '/v1/wantPart') {
        revoked = true;
        allow = false;
        reader.invalidatePeerAccess('dev-left');
      }
      return response;
    };
    expect((await reader.catchUp({ scopes: ['P'] })).complete).toBe(false);
    expect(revoked).toBe(true);
    expect(reader.vector('P')).toEqual({});
  });

  it('YR06 a write during checkpoint recovery survives atomic installation and is pushed to the source', async () => {
    const bus = new InstrumentedSwarmBus();
    const { left, right } = await checkpointPeers(bus);
    await right.replica.close();
    const { replica: reader } = await openNode(bus, 'reader');
    let edited = false;
    bus.interceptor = async ctx => {
      if (ctx.pathname === '/v1/wantPart' && !edited) {
        edited = true;
        await reader.write('P', [{ key: 'local', value: 'unsent' }]);
      }
      return ctx.proceed();
    };
    expect((await reader.catchUp({ scopes: ['P'] })).complete).toBe(true);
    expect(reader.get('P', 'local')).toEqual(['unsent']);
    expect(reader.get('P', 'deleted')).toEqual([null]);
    expect(left.replica.get('P', 'local')).toEqual(['unsent']);
  });

  for (const sdk of [true, false]) it(`YR06 partRead/1 recovers an offline author's signed checkpoint from two replicas and applies its tail sdk=${sdk}`, async () => {
    const bus = new InstrumentedSwarmBus();
    const { left, right, bundle } = await checkpointPeers(bus);
    await left.replica.write('P', [{ key: 'tail', value: 'tail' }]);
    await right.replica.close();
    const reopened = await openNode(bus, 'right', { dataDir: right.dataDir });
    reopened.network.list = () => [];
    const { replica: reader, dataDir } = await openNode(bus, 'reader', {
      folioSdkPath: sdk ? process.env.YURI_FOLIO_SDK_PATH : undefined,
    });
    const acknowledgements: string[] = [];
    bus.interceptor = async ctx => {
      if (ctx.pathname === '/v1/applied' && (await ctx.request.clone().json() as { checkpointId?: string }).checkpointId === bundle.manifest.checkpointId) {
        if (reader.covers('P', bundle.manifest.cut)) acknowledgements.push(ctx.toInstanceId);
        else acknowledgements.push('premature');
      }
      return ctx.proceed();
    };
    const result = await reader.catchUp({ scopes: ['P'] });
    const reads = bus.calls.filter(c => c.pathname === '/v1/wantPart');
    expect(new Set(reads.map(c => c.toInstanceId))).toEqual(new Set(['inst-left', 'inst-right']));
    expect(reads).toHaveLength(bundle.manifest.parts.length);
    expect(new Set(reads.map(c => JSON.parse(c.bodyText).partId)).size).toBe(reads.length);
    expect(acknowledgements.sort()).toEqual(['inst-left', 'inst-right']);
    expect(result.complete).toBe(true);
    expect(reader.get('P', 'doc')).toEqual(['x'.repeat(1024)]);
    expect(reader.get('P', 'deleted')).toEqual([null]);
    expect(reader.get('P', 'tail')).toEqual(['tail']);
    await reader.close();
    const restart = await openNode(bus, 'reader', { dataDir });
    expect(restart.replica.get('P', 'tail')).toEqual(['tail']);
    expect(restart.replica.get('P', 'deleted')).toEqual([null]);
  });

  it('YR06 slow pull receipt on P does not stall the durable commit of Q', async () => {
    const bus = new InstrumentedSwarmBus();
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    await a.replica.write('P', [{ key: 'row', value: 'p' }]);
    await b.replica.write('Q', [{ key: 'row', value: 'q' }]);
    const { replica: reader } = await openNode(bus, 'reader');
    const ackSent = barrier(), ackReturn = barrier();
    bus.interceptor = async ctx => {
      if (ctx.pathname === '/v1/want' && ctx.toInstanceId === 'inst-b') await ackSent.wait;
      if (ctx.pathname === '/v1/applied' && ctx.toInstanceId === 'inst-a') {
        ackSent.release();
        await ackReturn.wait;
      }
      return ctx.proceed();
    };
    const run = reader.sync();
    await Promise.race([ackSent.wait, run]);
    try {
      for (let i = 0; i < 128; i++) await Promise.resolve();
      expect(reader.get('Q', 'row')).toEqual(['q']);
    } finally { ackReturn.release(); }
    expect((await run).pulledOps).toBe(2);
  });

  it('YR06 concurrent 1–3 and 4–6 arrive in reverse order, no early receipt, deletion survives reopen', async () => {
    const bus = new InstrumentedSwarmBus();
    const a = await openNode(bus, 'a'), c = await openNode(bus, 'c');
    const offer = c.network.list(FOLIO_SERVICE_NAME).find(o => o.instanceId === 'inst-a')!;
    a.network.list = c.network.list = () => [];
    await a.replica.write('P', [
      { key: 'k', value: 'one' }, { key: 'k', value: 'two' }, { key: 'k', value: 'three' },
      { key: 'k', value: 'four' }, { key: 'k', value: 'five' }, { key: 'k', value: null },
    ]);
    expect((await c.replica.syncWithOffer(offer, 'P')).pulledOps).toBe(6);
    const { replica: reader, dataDir, network } = await openNode(bus, 'reader', { maxBatchOps: 3 });
    const low = barrier(), high = barrier();
    const starts: number[] = [];
    const receipts: number[] = [];
    reader.onDiagnostic?.(event => { if (event.phase === 'received') high.release(); });
    bus.resetStats();
    bus.interceptor = async ctx => {
      const data = await ctx.request.clone().json() as { ranges: { fromInclusive: number }[]; vector: Record<string, number> };
      if (ctx.pathname === '/v1/want') {
        const start = data.ranges[0]!.fromInclusive;
        starts.push(start);
        if (start === 1) await low.wait;
      }
      if (ctx.pathname === '/v1/applied') receipts.push(data.vector[a.replica.actorId]!);
      return ctx.proceed();
    };
    const run = reader.sync('P');
    try {
      for (let i = 0; i < 256 && starts.length < 2; i++) await Promise.resolve();
      expect(starts).toEqual([1, 4]);
      await Promise.race([high.wait, run]);
      expect(reader.vector('P')).toEqual({});
      expect(receipts).toEqual([]);
    } finally { low.release(); }
    expect((await run).pulledOps).toBe(6);
    expect(receipts).toEqual([3, 6]);
    expect(reader.vector('P')).toEqual({ [a.replica.actorId]: 6 });
    bus.resetStats();
    let estimates = 0;
    network.estimate = () => { estimates++; return []; };
    await reader.sync('P');
    expect(bus.calls.filter(c => c.pathname === '/v1/coverage')).toHaveLength(2);
    expect(bus.calls.filter(c => c.pathname === '/v1/want')).toHaveLength(0);
    expect(estimates).toBe(0);
    await reader.close();
    const restarted = await openNode(bus, 'reader', { dataDir });
    expect(restarted.replica.get('P', 'k')).toEqual([null]);
  });

  it('YR06 a stuck coverage request cannot block an already verified independent source', async () => {
    const bus = new InstrumentedSwarmBus();
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    await a.replica.write('P', [{ key: 'row', value: 'one' }]);
    await b.replica.write('Q', [{ key: 'row', value: 'two' }]);
    const { replica: reader } = await openNode(bus, 'reader');
    const blocked = barrier();
    bus.interceptor = async ctx => {
      if (ctx.pathname === '/v1/coverage' && ctx.toInstanceId === 'inst-a') await blocked.wait;
      return ctx.proceed();
    };
    vi.useFakeTimers();
    const run = reader.sync();
    try {
      for (let i = 0; i < 128; i++) await Promise.resolve();
      vi.advanceTimersByTime(0);
      for (let i = 0; i < 128; i++) await Promise.resolve();
      expect(reader.get('Q', 'row')).toEqual(['two']);
      expect(reader.get('P', 'row')).toEqual([]);
    } finally { blocked.release(); }
    expect((await run).pulledOps).toBe(2);
    expect(reader.get('P', 'row')).toEqual(['one']);
    expect(bus.calls.filter(c => c.pathname === '/v1/coverage')).toHaveLength(2);
    expect(bus.calls.filter(c => c.pathname === '/v1/want')).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('YR06 duplicate signed envelopes consume receive bytes once per copy and commit once without reassignment', async () => {
    const bus = new InstrumentedSwarmBus();
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    await a.replica.write('P', [{ key: 'row', value: 'first' }]);
    const order: string[] = [];
    const committed = barrier(), releaseObserver = barrier(), terminal = barrier();
    const { replica: reader } = await openNode(bus, 'reader', {
      faultHooks: {
        beforePersist: candidate => { order.push(`before:${candidate.accepted.length}`); },
        afterPersistBeforeCommit: () => { order.push('persisted'); },
      },
    });
    reader.subscribe(() => {
      order.push(`visible:${reader.vector('P')[a.replica.actorId]}`);
      committed.release();
    });
    let bytes = 0;
    bus.interceptor = async ctx => {
      if (ctx.pathname === '/v1/applied') order.push('receipt');
      const res = await ctx.proceed();
      if (ctx.pathname !== '/v1/want') return res;
      const data = await res.json() as { envelopes: unknown[] };
      bytes = Buffer.byteLength(JSON.stringify(data.envelopes[0]));
      return Response.json({ ...data, envelopes: [...data.envelopes, ...data.envelopes] });
    };
    const events: ReplicaDiagnostic[] = [];
    const off = reader.onDiagnostic?.(async event => {
      if (event.phase === 'received') await releaseObserver.wait;
      events.push(event);
      if (['complete', 'failed', 'cancelled'].includes(event.phase)) terminal.release();
    });
    expect(off).toBeDefined();
    const run = reader.sync('P');
    await Promise.race([committed.wait, run]);
    const result = await run;
    expect(order).toEqual(['before:1', 'persisted', 'visible:1', 'receipt']);
    expect(events.some(e => e.phase === 'applied')).toBe(false);
    releaseObserver.release();
    await terminal.wait;
    off?.();
    expect(result.pulledOps).toBe(1);
    expect(reader.get('P', 'row')).toEqual(['first']);
    expect(events.map(e => e.phase)).toEqual(['planning', 'fetch', 'route', 'received', 'commit', 'applied', 'complete']);
    expect(events.find(e => e.phase === 'received')?.appliedOps).toBe(0);
    expect(events.find(e => e.phase === 'commit')?.appliedOps).toBe(0);
    expect(events.find(e => e.phase === 'applied')).toMatchObject({
      duplicateBytes: bytes, receivedBytes: bytes * 2, uniqueAppliedOps: 1, reassignedBytes: 0,
    });
  });

  const seedCount = process.env.YURI_SWARM_NIGHTLY === '1' ? 1000 : 32;
  for (let seed = 0; seed < seedCount; seed++) {
    const primary = seed & 1 ? 'inst-c' : 'inst-a';
    const backup = seed & 1 ? 'inst-a' : 'inst-c';
    const oldBackup = !!(seed & 2);
    const lateFirst = !!(seed & 4);
    const throughSdk = !!(seed & 8);
    const delta = seed & 16 ? 1 : 0;
    it(`YR06 seed ${seed} ${primary} expires at 30000+${delta}, late delivery ${lateFirst ? 'before' : 'after'} takeover`, async () => {
      const bus = new InstrumentedSwarmBus();
      const a = await openNode(bus, 'a'), c = await openNode(bus, 'c');
      const offer = c.network.list(FOLIO_SERVICE_NAME).find(o => o.instanceId === 'inst-a')!;
      a.network.list = c.network.list = () => [];
      await a.replica.write('P', [{ key: 'key', value: 'one' }]);
      expect((await c.replica.syncWithOffer(offer, 'P')).pulledOps).toBe(1);
      let tick = 0;
      const { replica: reader, network } = await openNode(bus, 'reader', {
        monotonicNow: () => tick, folioSdkPath: throughSdk ? process.env.YURI_FOLIO_SDK_PATH : undefined,
      });
      expect(reader.engineInfo.hasPlanner).toBe(true);
      const list = network.list;
      network.list = service => list(service).map(o => oldBackup && o.instanceId === backup
        ? { ...o, metadata: { ...o.metadata, pullAck: undefined } } : o);
      const estimates: unknown[] = [];
      const jitter = Math.floor(seed / 32);
      network.estimate = (offers, intent) => {
        estimates.push([offers.map(o => o.instanceId), intent]);
        return offers.map(o => ({ instanceId: o.instanceId, rttMs: o.instanceId === primary ? 1 + jitter : 200 - jitter }));
      };
      const events: ReplicaDiagnostic[] = [];
      reader.onDiagnostic?.(event => { events.push(event); });
      bus.resetStats();
      const first = barrier(), second = barrier(), late = barrier(), deliver = barrier();
      const wants: string[] = [];
      const changes: string[] = [];
      reader.subscribe(scope => changes.push(scope));
      let signal: AbortSignal | undefined;
      bus.interceptor = async ctx => {
        const response = await ctx.proceed();
        if (ctx.pathname === '/v1/want') {
          wants.push(ctx.toInstanceId);
          if (wants.length === 1) { signal = ctx.request.signal; first.release(); await late.wait; }
          else { second.release(); await deliver.wait; }
        }
        return response;
      };
      vi.useFakeTimers();
      const run = reader.sync('P');
      try {
        await Promise.race([first.wait, run]);
        expect(wants).toEqual([primary]);
        expect(estimates).toEqual([[['inst-a', 'inst-c'], { goal: 'bulk', direction: 'receive' }]]);
        if (jitter) {
          tick = jitter * 911;
          vi.advanceTimersByTime(tick);
          expect(signal?.aborted).toBe(false);
        }
        vi.advanceTimersByTime(29_999 - tick);
        tick = 29_999;
        expect(signal?.aborted).toBe(false);
        expect(reader.vector('P')).toEqual({});
        tick = 30_000 + delta;
        vi.advanceTimersByTime(1 + delta);
        await Promise.race([second.wait, run]);
        expect(signal?.aborted).toBe(true);
        expect(wants).toEqual([primary, backup]);
        if (lateFirst) late.release();
        await Promise.resolve();
        expect(reader.vector('P')).toEqual({});
        deliver.release();
        const result = await run;
        late.release();
        expect(result.pulledOps).toBe(1);
        expect(reader.vector('P')).toEqual({ [a.replica.actorId]: 1 });
        expect(changes).toEqual(['P']);
        const applied = events.find(e => e.phase === 'applied');
        expect(applied?.reassignedBytes).toBeGreaterThan(0);
        expect(applied?.duplicateBytes).toBe(0);
        expect(events.filter(e => e.phase === 'fetch').map(e => e.workRef)).toEqual([applied?.workRef, applied?.workRef]);
        expect(new Set(events.filter(e => e.phase === 'fetch').map(e => e.attemptRef)).size).toBe(2);
        expect(bus.calls.filter(c => c.pathname === '/v1/applied').map(c => c.toInstanceId)).toEqual(oldBackup ? [] : [backup]);
        expect(vi.getTimerCount()).toBe(0);
      } finally { late.release(); deliver.release(); vi.useRealTimers(); }
    });
  }

  it('YR11 mid-flight rollback releases the planner and continues from SQLite over the old protocol', async () => {
    const bus = new InstrumentedSwarmBus();
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    await a.replica.write('P', [{ key: 'row', value: 'first' }, { key: 'row', value: 'last' }]);
    const { replica: reader } = await openNode(bus, 'reader', { maxBatchOps: 1 });
    const entered = barrier(), late = barrier();
    const starts: number[] = [];
    let pending: AbortSignal | undefined;
    bus.interceptor = async ctx => {
      const response = await ctx.proceed();
      if (ctx.pathname === '/v1/want') {
        starts.push((await ctx.request.clone().json() as { ranges: { fromInclusive: number }[] }).ranges[0]!.fromInclusive);
        if (starts.length === 2) { pending = ctx.request.signal; entered.release(); await late.wait; }
      }
      return response;
    };
    const run = reader.sync('P');
    await Promise.race([run, entered.wait]);
    try {
      expect(reader.get('P', 'row')).toEqual(['first']);
      reader.setMultiSourceEnabled?.(false);
      expect(pending?.aborted).toBe(true);
      expect((await run).pulledOps).toBe(2);
      expect(reader.get('P', 'row')).toEqual(['last']);
      expect(starts).toEqual([1, 2, 2]);
      expect(bus.calls.filter(c => c.pathname === '/v1/applied')).toHaveLength(1);
    } finally { late.release(); }
  });

  it('YR05 overlapping manual, periodic and write demand share a range through a concurrent local edit', async () => {
    const bus = new InstrumentedSwarmBus();
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    await a.replica.write('P', [{ key: 'external', value: 'first' }]);
    // Restoring real timers must not advance a one-millisecond scenario by the age of the test process.
    let tick = 0;
    vi.useFakeTimers();
    const { replica: reader } = await openNode(bus, 'reader', { syncIntervalMs: 1, monotonicNow: () => tick });
    const entered = barrier(), resume = barrier();
    bus.interceptor = async ctx => {
      const response = await ctx.proceed();
      if (ctx.pathname === '/v1/want') { entered.release(); await resume.wait; }
      return response;
    };
    const first = reader.sync('P');
    await Promise.race([entered.wait, first]);
    const concurrent = reader.catchUp({ scopes: ['P'] });
    await reader.write('P', [{ key: 'local', value: 'second' }]);
    const tail = reader.sync('P');
    tick = 1;
    vi.advanceTimersByTime(1);
    vi.useRealTimers();
    resume.release();
    await Promise.all([first, concurrent, tail]);
    expect(bus.calls.filter(c => c.pathname === '/v1/want')).toHaveLength(1);
    expect(reader.get('P', 'external')).toEqual(['first']);
    expect(a.replica.get('P', 'local')).toEqual(['second']);
    expect(b.replica.get('P', 'local')).toEqual(['second']);
    expect(bus.calls.filter(c => c.pathname === '/v1/coverage'), bus.calls.map(c => `${c.toInstanceId} ${c.pathname} ${c.status}`).join(', ')).toHaveLength(2);
  });

  it('YR11 local persistence failure sends no pull receipt, other partitions commit, restart recovers without clearing local writes', async () => {
    const bus = new InstrumentedSwarmBus();
    const { network: netA, replica: a } = await openNode(bus, 'a');
    const { network: netB, replica: b } = await openNode(bus, 'b');
    netA.list = netB.list = () => [];
    await a.write('P', [{ key: 'p', value: 'disk' }]);
    await b.write('Q', [{ key: 'q', value: 'other' }]);
    const { replica: reader, dataDir } = await openNode(bus, 'reader', {
      faultHooks: { beforePersist(candidate) { if (candidate.scope === 'P') throw new Error('disk full'); } },
    });
    const events: ReplicaDiagnostic[] = [];
    reader.onDiagnostic?.(event => { events.push(event); });
    await reader.write('local', [{ key: 'key', value: 'pending' }]);
    const result = await reader.catchUp({ scopes: ['P', 'Q'] });
    expect(result.complete).toBe(false);
    expect(result.results.find(r => r.peerInstanceId === 'inst-b')?.ok).toBe(true);
    expect(result.results.find(r => r.peerInstanceId === 'inst-a')?.error).toContain('storage');
    expect(reader.vector('P')).toEqual({});
    expect(reader.get('Q', 'q')).toEqual(['other']);
    expect(bus.calls.filter(c => c.pathname === '/v1/applied').map(c => c.toInstanceId)).toEqual(['inst-b']);
    expect(events.some(e => e.waitReason === 'storage')).toBe(true);
    await reader.close();
    const { replica: restarted } = await openNode(bus, 'reader', { dataDir });
    expect(restarted.vector('P')).toEqual({});
    expect(restarted.get('Q', 'q')).toEqual(['other']);
    expect(restarted.get('local', 'key')).toEqual(['pending']);
    expect((await restarted.sync()).pulledOps).toBe(1);
    expect(restarted.get('P', 'p')).toEqual(['disk']);
    expect(a.get('local', 'key')).toEqual(['pending']);
    expect(b.get('local', 'key')).toEqual(['pending']);
  });

  it('YR06 B commits its independent partition while A is stalled, C takes over only the failed range', async () => {
    const bus = new InstrumentedSwarmBus();
    const { replica: a, network: netA } = await openNode(bus, 'a');
    const { replica: b, network: netB } = await openNode(bus, 'b');
    const { replica: c, network: netC } = await openNode(bus, 'c');
    const offerA = netC.list(FOLIO_SERVICE_NAME).find(o => o.instanceId === 'inst-a')!;
    // Only reader initiates background discovery. C holds A's original signed records.
    for (const net of [netA, netB, netC]) net.list = () => [];
    await a.write('P', [{ key: 'p', value: 'one' }]);
    await b.write('Q', [{ key: 'q', value: 'two' }]);
    expect((await c.syncWithOffer(offerA, 'P')).pulledOps).toBe(1);
    const { replica: reader } = await openNode(bus, 'reader', { folioSdkPath: process.env.YURI_FOLIO_SDK_PATH });
    const events: ReplicaDiagnostic[] = [];
    reader.onDiagnostic?.(event => { events.push(event); });
    const blocked = barrier();
    const disconnect = barrier();
    const changes: string[] = [];
    reader.subscribe(scope => changes.push(scope));
    bus.resetStats();
    bus.interceptor = async ctx => {
      if (ctx.pathname === '/v1/want' && ctx.toInstanceId === 'inst-a') {
        blocked.release();
        await disconnect.wait;
        throw new Error('source lost');
      }
      return ctx.proceed();
    };
    const run = reader.sync();
    await Promise.race([blocked.wait, run]);
    // Drain only runnable jobs at the barrier. No timers or clock advancement.
    for (let step = 0; step < 256 && !changes.length; step++) await Promise.resolve();
    try {
      expect(reader.get('Q', 'q')).toEqual(['two']);
      expect(reader.vector('P')).toEqual({});
      expect(events.some(e => e.sourceDeviceId === 'dev-a' && e.streamId === 'test-stream-inst-a')).toBe(true);
    } finally { disconnect.release(); }
    expect((await run).pulledOps).toBe(2);
    expect(changes).toEqual(['Q', 'P']);
    expect(reader.vector('P')).toEqual({ [a.actorId]: 1 });
    expect(events.find(e => e.sourceDeviceId === 'dev-c' && e.phase === 'applied')?.streamId).toBe('test-stream-inst-c');
    for (const call of bus.calls.filter(c => c.pathname === '/v1/want')) {
      expect(call.bodyText).not.toMatch(/test-stream|sourceDeviceId|streamId|dev-[abc]/);
    }
    const takeover = bus.calls.filter(c => c.toInstanceId === 'inst-c' && c.pathname === '/v1/want');
    expect(takeover).toHaveLength(1);
    expect(JSON.parse(takeover[0]!.bodyText).ranges).toEqual([{ actor: a.actorId, fromInclusive: 1, throughInclusive: 1 }]);
  });
});

describe.skipIf(!HAS_NATIVE_FOLIO)('Swarm temporal replica exchange', () => {
  it('YR11 empty legacy want responses leave the advertised range incomplete', async () => {
    const bus = new InstrumentedSwarmBus();
    const a = await openNode(bus, 'a');
    a.network.list = () => [];
    await a.replica.write('P', [{ key: 'key', value: 'pending' }]);
    const { replica: reader } = await openNode(bus, 'reader', { multiSource: false });
    bus.interceptor = ctx => ctx.pathname === '/v1/want'
      ? Promise.resolve(Response.json({ type: 'ops', envelopes: [], more: false })) : ctx.proceed();
    const result = await reader.catchUp({ scopes: ['P'] });
    expect(result.complete).toBe(false);
    expect(result.scopes[0]?.gaps).toEqual([{ actor: a.replica.actorId, fromInclusive: 1, throughInclusive: 1 }]);
    expect(reader.vector('P')).toEqual({});
    bus.interceptor = null;
    expect((await reader.catchUp({ scopes: ['P'] })).complete).toBe(true);
    expect(reader.get('P', 'key')).toEqual(['pending']);
  });

  it('YR05 a stalled diagnostic listener has at most 200 queued events and never blocks sync or survives unsubscribe', async () => {
    const { replica } = await openNode(new InstrumentedSwarmBus(), 'alone');
    const unblock = barrier();
    const seen: string[] = [];
    const off = replica.onDiagnostic?.(async event => {
      seen.push(event.phase);
      if (seen.length === 1) await unblock.wait;
    });
    for (let i = 0; i < 135; i++) await replica.sync();
    expect(seen).toEqual(['planning']);
    unblock.release();
    for (let i = 0; i < 512; i++) await Promise.resolve();
    expect(seen.length).toBeLessThanOrEqual(201);
    expect(seen.filter(phase => phase === 'failed')).toHaveLength(135);
    off?.();
    const count = seen.length;
    await replica.sync();
    expect(seen).toHaveLength(count);
  });

  it('YR11 a legacy library or disabled planner uses only original messages with vector-only peers', async () => {
    const legacy = process.env.YURI_FOLIO_LEGACY_LIB_PATH ??
      path.resolve(EVIDENCE_FOLIO_ROOT, RELEASE_PLATFORM_KEY, 'lib', defaultFolioLibraryFilename());
    const legacyLib = existsSync(legacy) ? legacy : TEST_FOLIO_LIB!;
    const bus = new InstrumentedSwarmBus();
    const a = await openNode(bus, 'a'), b = await openNode(bus, 'b');
    a.network.list = b.network.list = () => [];
    await a.replica.write('P', [{ key: 'p', value: 'one' }]);
    await b.replica.write('Q', [{ key: 'q', value: 'two' }]);
    const { network, replica: reader } = await openNode(bus, 'reader', {
      folioLibPath: legacyLib, folioSdkPath: process.env.YURI_FOLIO_SDK_PATH,
      multiSource: existsSync(legacy),
    });
    if (existsSync(legacy)) expect(reader.engineInfo.hasPlanner).toBe(false);
    let estimates = 0;
    network.estimate = () => { estimates++; return []; };
    bus.interceptor = async ctx => {
      const response = await ctx.proceed();
      if (ctx.pathname !== '/v1/coverage') return response;
      const data = await response.json() as { scopes: { available?: unknown }[] };
      for (const scope of data.scopes) delete scope.available;
      return Response.json(data);
    };
    expect((await reader.sync()).pulledOps).toBe(2);
    expect(reader.get('P', 'p')).toEqual(['one']);
    expect(reader.get('Q', 'q')).toEqual(['two']);
    expect(estimates).toBe(0);
    expect(bus.calls.every(c => ['/v1/hello', '/v1/coverage', '/v1/want', '/v1/ops'].includes(c.pathname))).toBe(true);
  });

  it('YR05 pause releases a stuck wire request even when the network delivers its old response after resume', async () => {
    const bus = new InstrumentedSwarmBus();
    const { replica: a, network } = await openNode(bus, 'a');
    network.list = () => [];
    await a.write('catalog', [{ key: 'key', value: 'old' }]);
    const { replica: b } = await openNode(bus, 'b');
    const late = barrier(), started = barrier();
    let first = true;
    bus.interceptor = async ctx => {
      const response = await ctx.proceed();
      if (first && ctx.pathname === '/v1/want') {
        first = false;
        started.release();
        await late.wait;
      }
      return response;
    };
    let aborted = false;
    const run = b.sync().then(summary => { aborted = summary.results[0]?.aborted === true; });
    await started.wait;
    b.setPaused(true);
    for (let i = 0; !aborted && i < 128; i++) await Promise.resolve();
    try {
      expect(aborted).toBe(true);
      await a.write('catalog', [{ key: 'key', value: 'new' }]);
      b.setPaused(false);
      expect((await b.sync()).pulledOps).toBe(2);
    } finally { late.release(); }
    await run;
    expect(b.get('catalog', 'key')).toEqual(['new']);
  });

  it('YR11 legacy sync exposes a single anonymous terminal event, detachable without polling', async () => {
    const bus = new InstrumentedSwarmBus();
    const { replica: a } = await openNode(bus, 'private-source');
    const { replica: b } = await openNode(bus, 'private-reader');
    await a.write('private-scope', [{ key: 'private-key', value: 'private-value' }]);
    const events: { phase: string }[] = [];
    const off = b.onDiagnostic?.(event => { events.push(event); });
    await b.sync('private-scope');
    off?.();
    await b.sync('private-scope');
    expect(events.filter(e => e.phase === 'complete')).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('private-');
    expect(JSON.stringify(events)).not.toContain(a.actorId);
  });

  it('YR05 pause at the persistence boundary fences the old generation, resume reads the durable cut', async () => {
    const bus = new InstrumentedSwarmBus();
    const { replica: source } = await openNode(bus, 'source');
    await source.write('catalog', [{ key: 'row', value: 'first' }]);
    let pause = true;
    const { replica: reader } = await openNode(bus, 'reader', {
      faultHooks: { beforePersist: () => { if (pause) reader.setPaused(true); } },
    });
    const result = await reader.sync('catalog');
    expect(reader.vector('catalog')).toEqual({});
    expect(result.pulledOps).toBe(0);
    expect(result.results[0]?.aborted).toBe(true);
    const count = bus.calls.length;
    await reader.sync();
    expect(bus.calls).toHaveLength(count);
    pause = false;
    reader.setPaused(false);
    expect((await reader.sync()).pulledOps).toBe(1);
    expect(reader.get('catalog', 'row')).toEqual(['first']);
  });

  it('YR11 rejects an applied response without durable coverage and recovers pending writes on restart', async () => {
    const bus = new InstrumentedSwarmBus();
    const { replica: a, dataDir } = await openNode(bus, 'a');
    const { replica: b } = await openNode(bus, 'b');
    bus.interceptor = async ({ pathname, proceed }) => pathname === '/v1/ops'
      ? Response.json({ type: 'applied', acceptedCount: 1 }) : proceed();
    await a.write('catalog', [{ key: 'pending', value: 'saved' }]);
    const result = await a.sync('catalog');
    expect(result.peersSucceeded).toBe(0);
    expect(result.pushedOps).toBe(0);
    expect(b.get('catalog', 'pending')).toEqual([]);
    await a.close();
    bus.interceptor = null;
    const { replica: restarted } = await openNode(bus, 'a', { dataDir });
    expect(restarted.get('catalog', 'pending')).toEqual(['saved']);
    expect((await restarted.sync('catalog')).pushedOps).toBe(1);
    expect(b.get('catalog', 'pending')).toEqual(['saved']);
  });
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
