/** Replay with Bun. Synthetic identities on loopback, real HTTP bytes, F5 signatures and SQLite transactions. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Handler, Identity, Network, Offer } from '../contracts.ts';
import { createReplica, type ReplicaInstance } from './index.ts';

const rounds = Number(process.env.YURI_REPLICA_BENCH_ROUNDS ?? 30);
const kib = Number(process.env.YURI_REPLICA_BENCH_KIB ?? 512);
const rate = Number(process.env.YURI_REPLICA_BENCH_MBPS ?? 0);
const shared = process.env.YURI_REPLICA_BENCH_SHARED === '1';
const scenarios = ['one-peer-edit', 'two-peer-edit'];
if (process.env.YURI_REPLICA_BENCH_EDITS_ONLY !== '1') scenarios.push('checkpoint');
if (!Number.isSafeInteger(rounds) || rounds <= 0 || !Number.isSafeInteger(kib) || kib < 1 || kib >= 65536 || !Number.isFinite(rate) || rate < 0) {
  throw new Error('Invalid benchmark options');
}
const root = mkdtempSync(path.join(tmpdir(), 'yuri-replica-bench-'));
const services = new Map<string, { offer: Offer; handler: Handler }>();
const calls = new Map<string, { handler: Handler; principal: Identity }>();
const nodes = new Set<ReplicaInstance>();
const runtime = 'bun';
const { serve }: {
  serve(opts: { hostname: string; port: number; fetch(req: Request): Promise<Response> }): {
    url: URL; stop(force: boolean): Promise<void>;
  };
} = await import(runtime);
const server = serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const url = new URL(req.url);
  const call = calls.get(url.search);
  if (!call) return new Response(null, { status: 404 });
  calls.delete(url.search);
  const response = await call.handler(req, { principal: call.principal, signal: req.signal });
  if (!rate || url.pathname !== '/v1/wantPart') return response;
  // Optional independent link cap. Only transfer pacing uses a timer. Measurements always end on durable completion.
  const bytes = await response.arrayBuffer();
  await new Promise(resolve => setTimeout(resolve, bytes.byteLength * 8 / (rate * 1000)));
  return new Response(bytes, { status: response.status, headers: response.headers });
} });

let targets: string[] = [];
let requests = 0, received = 0, partSources = new Set<string>();
function network(id: string): Network {
  const self = { issuerId: 'test', networkId: 'local', accountId: 'test', appId: 'test', deviceId: id, instanceId: id };
  return {
    self,
    estimate: shared ? offers => offers.map(o => ({ instanceId: o.instanceId, sharedBudgetRef: 'test-uplink' })) : undefined,
    publish(service, metadata, handler) {
      services.set(id, { offer: { id, service, metadata, revision: '1', instanceId: id, deviceId: id, expiresAt: Date.now() + 3600000 }, handler });
      return () => { services.delete(id); };
    },
    list: () => id.startsWith('reader') ? targets.map(key => services.get(key)!.offer) : [],
    async request([offer], req) {
      const pathname = new URL(req.url).pathname;
      const key = `?${randomUUID()}`;
      calls.set(key, { handler: services.get(offer!.instanceId)!.handler, principal: self });
      requests++;
      if (pathname === '/v1/wantPart') partSources.add(offer!.instanceId);
      try {
        const res = await fetch(new URL(pathname + key, server.url), { method: 'POST', body: await req.arrayBuffer(), signal: req.signal });
        const bytes = await res.arrayBuffer();
        received += bytes.byteLength;
        return new Response(bytes, { status: res.status });
      } finally { calls.delete(key); }
    },
  };
}

async function node(id: string, multiSource = true) {
  const replica = await createReplica({ network: network(id), syncIntervalMs: 0, multiSource,
    dataDir: path.join(root, id), authorizePeer: () => true });
  nodes.add(replica);
  if (!replica.engineInfo.hasPartRead || !replica.engineInfo.hasPlanner) throw new Error('Folio 007 is required');
  return replica;
}

type Sample = { scenario: string; multiSource: boolean; round: number; ms: number; requests: number; received: number; sources: number };
const samples: Sample[] = [];
try {
  const author = await node('author'), left = await node('left'), right = await node('right');
  const payload = 'x'.repeat(kib * 1024);
  await author.write('bulk', [{ key: 'doc', value: payload }]);
  const bundle = await author.exportCheckpoint('bulk');
  for (const peer of [left, right]) {
    await peer.syncWithOffer(services.get('author')!.offer, 'bootstrap');
    await peer.installCheckpoint('bulk', bundle.manifest, bundle.parts);
  }
  await author.close();
  const { abiMajor, abiMinor, capabilities, mode } = left.engineInfo;
  for (const scenario of scenarios) {
    targets = scenario === 'one-peer-edit' ? ['left'] : ['left', 'right'];
    const scope = scenario === 'checkpoint' ? 'bulk' : scenario;
    const readers = new Map<boolean, ReplicaInstance>();
    for (let round = -1; round < rounds; round++) {
      if (scope !== 'bulk') {
        await left.write(scope, [{ key: 'doc', value: String(round) }]);
        if (targets.length > 1) await right.syncWithOffer(services.get('left')!.offer, scope);
      }
      for (const multiSource of round % 2 === 0 ? [true, false] : [false, true]) {
        let reader = readers.get(multiSource);
        if (!reader) {
          reader = await node(`reader-${scenario}-${multiSource}-${round}`, multiSource);
          await reader.sync('bootstrap');
          await reader.sync('bootstrap');
          if (scope !== 'bulk') readers.set(multiSource, reader);
        }
        requests = received = 0;
        partSources = new Set();
        const start = performance.now();
        const result = await reader.sync(scope);
        const ms = performance.now() - start;
        if (result.peersSucceeded !== targets.length || reader.get(scope, 'doc')[0] !== (scope === 'bulk' ? payload : String(round))) {
          throw new Error(`Incomplete ${scenario} round ${round}`);
        }
        if (scope === 'bulk') {
          const expected = multiSource && !shared && bundle.parts.size > 1 ? 2 : 1;
          if (partSources.size !== expected) throw new Error(`Expected ${expected} actual sources, saw ${partSources.size}`);
          await reader.close();
          nodes.delete(reader);
          rmSync(path.join(root, `reader-${scenario}-${multiSource}-${round}`), { recursive: true, force: true });
        }
        if (round >= 0) samples.push({ scenario, multiSource, round, ms, requests, received, sources: partSources.size });
      }
    }
  }
  console.log(JSON.stringify({ platform: `${process.platform}-${process.arch}`, runtime: process.versions.bun,
    mode, abiMajor, abiMinor, capabilities: String(capabilities), rounds, kib, perSourceMbps: rate, shared, samples }));
  for (const scenario of scenarios) for (const multiSource of [false, true]) {
    const group = samples.filter(s => s.scenario === scenario && s.multiSource === multiSource).sort((a, b) => a.ms - b.ms);
    const median = group[Math.ceil(group.length / 2) - 1]!;
    console.log(JSON.stringify({ scenario, multiSource, rounds, maxRequests: Math.max(...group.map(s => s.requests)), p50Ms: +median.ms.toFixed(3),
      p95Ms: +group[Math.ceil(group.length * .95) - 1]!.ms.toFixed(3), medianRequests: median.requests,
      medianResponseBytes: median.received, medianSources: median.sources,
      ...(scenario === 'checkpoint' ? { medianMiBps: +(kib * 1000 / (1024 * median.ms)).toFixed(3) } : {}) }));
  }
} finally {
  await Promise.all([...nodes].map(replica => replica.close()));
  await server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
