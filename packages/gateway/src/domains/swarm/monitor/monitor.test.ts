import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { Identity, Network, Offer } from '../contracts.ts';
import { createNetworkService, type NetworkObservationEvent, type NetworkService, type NetworkStatus } from '../network/index.ts';
import { openDevicePolicies } from '../permissions.ts';
import { createReplica, type ReplicaInstance } from '../replica/index.ts';
import { SwarmMonitor, SwarmMonitorLayer, createFolioHostedClient, createMonitor } from './index.ts';

function makeIdentity(deviceId: string, instanceId: string): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acct-test',
    networkId: 'net-test',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

function createStubEnv(options?: {
  self?: Identity;
  offersByService?: Record<string, Offer[]>;
  status?: NetworkStatus;
  initialObservations?: NetworkObservationEvent[];
  scopes?: Record<string, { entries: Array<[string, readonly (string | null)[]]>; vector: Record<string, number> }>;
}) {
  const self = options?.self ?? makeIdentity('dev-local', 'inst-local');
  const offersByService = options?.offersByService ?? {};
  const obsListeners = new Set<(event: NetworkObservationEvent) => void>();
  const obsBuffer: NetworkObservationEvent[] = [...(options?.initialObservations ?? [])];
  const repListeners = new Set<(scope: string, keys: readonly string[]) => void>();
  const scopes = options?.scopes ?? {};

  const statusValue: NetworkStatus = options?.status ?? {
    available: true,
    connected: true,
    self,
    devices: [
      { deviceId: self.deviceId, name: 'Local Mac', online: true, services: ['catalog', 'folio'] },
      { deviceId: 'dev-desk', name: 'Studio Desktop', online: true, services: ['provider', 'folio'] },
    ],
  };

  const network: Network = {
    self,
    list: (service) => offersByService[service] ?? [],
    publish: () => () => {},
    request: async () => new Response('ok'),
  };

  const accounts = {
    ready: async () => {},
    status: async () => statusValue,
    account: {} as NetworkService['account'],
    getNetwork: () => null,
    requireNetwork: () => {
      throw new Error('not implemented');
    },
    onIdentityChange: () => () => {},
    observe: (listener: (event: NetworkObservationEvent) => void) => {
      obsListeners.add(listener);
      return () => {
        obsListeners.delete(listener);
      };
    },
    getObservations: (limit?: number) => (limit === undefined ? [...obsBuffer] : obsBuffer.slice(-limit)),
    updateAccessPolicy: () => {},
    setRelayTransit: async () => {},
    getRelayTransit: () => true,
    getAccessPolicy: () => ({ agentAccess: 'full' as const }),
    handleHttp: async () => new Response(null, { status: 404 }),
    close: async () => {},
  } satisfies NetworkService;

  const replica = {
    actorId: `${self.deviceId}:${self.instanceId}`,
    engineInfo: {
      contract: 'folio.replication/1' as const,
      mode: 'custom-adapter' as const,
      abiMajor: 1,
      abiMinor: 1,
      capabilities: 0n,
      hasDeltaTx: true,
      hasCheckpointStream: true,
      hasReplication: true,
      hasNativeAuth: true,
      libraryPath: 'test',
    },
    closed: false,
    policyEpoch: 1,
    get: (scope: string, key: string) => {
      const found = scopes[scope]?.entries.find(([k]) => k === key);
      return found ? found[1] : [];
    },
    scan: (scope: string, prefix: string) =>
      (scopes[scope]?.entries ?? []).filter(([k]) => k.startsWith(prefix)),
    write: async () => {},
    vector: (scope: string) => ({ ...(scopes[scope]?.vector ?? {}) }),
    subscribe: (listener: (scope: string, keys: readonly string[]) => void) => {
      repListeners.add(listener);
      return () => {
        repListeners.delete(listener);
      };
    },
    scopes: () => Object.keys(scopes).sort(),
    covers: () => true,
    sync: async () => ({
      peersAttempted: 0,
      peersSucceeded: 0,
      peersSkippedUnauthorized: 0,
      pulledOps: 0,
      pushedOps: 0,
      results: [],
    }),
    syncWithOffer: async () => {
      throw new Error('not implemented');
    },
    onPeerOnline: async () => {
      throw new Error('not implemented');
    },
    grantPeerAccess: async () => null,
    catchUp: async () => {
      throw new Error('not implemented');
    },
    revokePeer: () => {},
    paused: false,
    setPaused: () => {},
    onSync: () => () => {},
    exportCheckpoint: async () => {
      throw new Error('not implemented');
    },
    installCheckpoint: async () => {
      throw new Error('not implemented');
    },
    invalidatePeerAccess: () => {},
    updateAuthPolicy: () => {},
    close: async () => {},
  } satisfies ReplicaInstance;

  return {
    self,
    network,
    accounts,
    replica,
    emitObservation(event: NetworkObservationEvent) {
      obsBuffer.push(event);
      for (const l of obsListeners) l(event);
    },
    emitReplicaChange(scope: string, keys: readonly string[]) {
      for (const l of repListeners) l(scope, keys);
    },
  };
}

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'swarm-monitor-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('swarm monitor — Slice 1: services & routing', () => {
  it('returns real offers with deviceName, observed transport/latency/health, and no fake data', async () => {
    const dataDir = await makeTempDir();
    let clock = 1_700_000_000_000;
    const env = createStubEnv({
      offersByService: {
        catalog: [
          {
            id: 'offer-local-cat',
            service: 'catalog',
            instanceId: 'inst-local',
            deviceId: 'dev-local',
            revision: 'rev-1',
            expiresAt: clock + 60_000,
            metadata: {},
          },
        ],
        provider: [
          {
            id: 'offer-desk-prov',
            service: 'provider',
            instanceId: 'inst-desk',
            deviceId: 'dev-desk',
            revision: 'rev-5',
            expiresAt: clock + 60_000,
            metadata: {},
          },
        ],
        folio: [
          {
            id: 'offer-expired-folio',
            service: 'folio',
            instanceId: 'inst-old',
            deviceId: 'dev-old',
            revision: 'rev-0',
            expiresAt: clock - 1_000,
            metadata: {},
          },
        ],
      },
      initialObservations: [
        {
          streamId: 'stream-1',
          kind: 'ready',
          timestamp: clock - 500,
          service: 'provider',
          peerAlias: 'dev-desk',
          pathKind: 'direct_tcp',
          handshakeMs: 12,
        },
      ],
    });

    const monitor = await createMonitor(
      { network: env.network, replica: env.replica, dataDir, accounts: env.accounts },
      { now: () => clock },
    );

    try {
      const caller = { principal: env.self, signal: new AbortController().signal };
      const res = await monitor.handle(new Request('http://local/api/yuri/swarm/services'), caller);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      const body = (await res.json()) as { services: Array<Record<string, unknown>> };

      expect(body.services).toEqual([
        {
          service: 'catalog',
          instanceId: 'inst-local',
          deviceId: 'dev-local',
          deviceName: 'Local Mac',
          revision: 'rev-1',
          health: 'healthy',
          transport: 'local',
          expiresAt: clock + 60_000,
        },
        {
          service: 'folio',
          instanceId: 'inst-old',
          deviceId: 'dev-old',
          revision: 'rev-0',
          health: 'unavailable',
          transport: 'unknown',
          expiresAt: clock - 1_000,
        },
        {
          service: 'provider',
          instanceId: 'inst-desk',
          deviceId: 'dev-desk',
          deviceName: 'Studio Desktop',
          revision: 'rev-5',
          health: 'healthy',
          transport: 'direct',
          latencyMs: 12,
          expiresAt: clock + 60_000,
        },
      ]);

      // Degraded observation immediately reflects on remote offer health
      clock += 100;
      env.emitObservation({
        streamId: 'stream-2',
        kind: 'degraded',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-desk',
        pathKind: 'relay',
        reason: 'packet_loss',
      });

      const res2 = await monitor.handle(new Request('http://local/api/yuri/swarm/services'), caller);
      const body2 = (await res2.json()) as { services: Array<Record<string, unknown>> };
      const deskProvider = body2.services.find((s) => s.service === 'provider' && s.deviceId === 'dev-desk');
      expect(deskProvider).toMatchObject({
        health: 'degraded',
        transport: 'relay',
      });

      // Unknown route and invalid method return explicit 404 / 405
      const notFound = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/trigger', { method: 'POST' }), caller);
      expect(notFound.status).toBe(404);
      const wrongMethod = await monitor.handle(new Request('http://local/api/yuri/swarm/services', { method: 'POST' }), caller);
      expect(wrongMethod.status).toBe(405);
    } finally {
      await monitor.close();
    }
  });
});

describe('swarm monitor — Slice 2: traffic aggregation & redaction', () => {
  it('YR10 hides revoked source details and its delayed samples without removing unrelated work', async () => {
    const env = createStubEnv();
    const monitor = await createMonitor({ ...env, dataDir: await makeTempDir() });
    try {
      const caller = { principal: env.self, signal: new AbortController().signal };
      const stream = { streamId: 'hidden-stream', peerAlias: 'revoked-device', service: 'folio' };
      env.emitObservation({ ...stream, kind: 'ready', timestamp: 1, businessBytesReceived: 8 });
      const progress = { runRef: 'run', workRef: 'hidden-work', sourceDeviceId: stream.peerAlias, scopeClass: 'body', state: 'receiving', elapsedMs: 1 } as const;
      monitor.recordReplicaProgress(progress);
      env.emitObservation({ ...stream, kind: 'revoked', timestamp: 2, reason: 'device_revoked' });
      monitor.recordReplicaProgress({ ...progress, elapsedMs: 3, receivedBytes: 123 });
      monitor.recordReplicaProgress({ ...progress, workRef: 'other-work', sourceDeviceId: 'active-device', elapsedMs: 4, receivedBytes: 16 });
      for (const query of ['local=1', 'export=1']) {
        const response = await monitor.handle(new Request(`http://local/api/yuri/swarm/traffic?${query}`), caller);
        expect(await response.json()).toMatchObject({ entries: [], timeline: [{ receivedBytes: 16 }], summary: { bytesReceived: 0 } });
      }
    } finally { await monitor.close(); }
  });
  it('YR12 panel reads and YR10 explicit export use only authorized local data, even for pre-open failures', async () => {
    const env = createStubEnv();
    let extra = 0;
    let blockedDevices: string[] = [];
    const accounts = { ...env.accounts, async status() { extra++; return env.accounts.status(); },
      getAccessPolicy: () => ({ agentAccess: 'full' as const, blockedDevices }) };
    const monitor = await createMonitor({ accounts, dataDir: await makeTempDir(),
      network: { ...env.network, list: () => { extra++; return []; }, request: async () => { extra++; return new Response(); } },
      replica: { ...env.replica, async sync() { extra++; return env.replica.sync(); } } });
    const read = (query: string) => monitor.handle(new Request(`http://local/api/yuri/swarm/traffic?${query}`),
      { principal: env.self, signal: new AbortController().signal });
    try {
      expect(monitor.getPolicy().allowRelayTransit).toBe(true);
      const peer = 'stable-private-device';
      const attempt = { streamId: 'dial:private-address', service: 'folio', peerAlias: peer, attemptRef: 'private-try' };
      env.emitObservation({ ...attempt, kind: 'selected', timestamp: 0 });
      env.emitObservation({ ...attempt, kind: 'route_evaluated', timestamp: 1, goal: 'bulk', confidence: 'stale',
        sampleAgeMs: 5200, candidateCount: 2, routeRef: 'private-route', decision: 'rejected', reason: '192.0.2.1' });
      env.emitObservation({ ...attempt, kind: 'closed', timestamp: 2, reason: 'denied', wireBytesReceived: 16 });
      monitor.recordReplicaProgress({ runRef: 'private-run', workRef: 'private-work', attemptRef: attempt.attemptRef,
        sourceDeviceId: peer, scopeClass: 'body', state: 'failed', elapsedMs: 2, waitReason: 'permission' });
      monitor.recordTraffic({ callId: 'private-operation', targetDevice: peer, operation: 'private-name', status: 'failed',
        detail: { vector: 'private-vector', alias: 'private-title', any: '/private/path', apiKey: 'private-secret' } });
      for (let i = 0; i < 32; i++) await read('local=1');
      const response = await read('export=1');
      expect(extra).toBe(0);
      const report = await response.json();
      expect(report).toMatchObject({ schema: 'yuri.swarm.diagnostics/1', summary: { bytesReceived: 0 },
        timeline: [{ attempt: 1, waitReason: 'permission' }], entries: expect.arrayContaining([
          expect.objectContaining({ status: 'failed', routes: [expect.objectContaining({ attempt: 1, candidateCount: 2, confidence: 'stale', sampleAgeMs: 5200, decision: 'rejected' })] }),
        ]) });
      expect(JSON.stringify(report)).not.toMatch(/private|192\.0\.2|token|vector|secret|Device|startedAt/);
      blockedDevices = [peer];
      expect(await (await read('export=1')).json()).toMatchObject({ entries: [], timeline: [] });
      expect(await (await read('local=1')).json()).toMatchObject({ entries: [] });
    } finally { await monitor.close(); }
  });
  it('YR10 keeps a route change in one attempt, then attributes a source change to the same work', async () => {
    const env = createStubEnv();
    const monitor = await createMonitor({ ...env, dataDir: await makeTempDir() });
    try {
      const work = { runRef: 'run-a', workRef: 'work-a', scopeClass: 'body' } as const;
      const first = { ...work, attemptRef: 'try-a', sourceDeviceId: 'dev-desk', streamId: 's1' };
      const progress = monitor.recordReplicaProgress;
      progress({ ...first, state: 'receiving', elapsedMs: 0, gaps: 2 });
      const stream = { streamId: 's1', attemptRef: 'try-a', service: 'folio', peerAlias: 'dev-desk' };
      env.emitObservation({ ...stream, kind: 'ready', timestamp: 1, pathKind: 'direct', businessBytesReceived: 10 });
      env.emitObservation({ ...stream, kind: 'route_changed', timestamp: 2, pathKind: 'relay', relayCount: 2, businessBytesReceived: 15 });
      progress({ ...first, state: 'waiting', elapsedMs: 3, waitReason: 'source_lost', gaps: 1 });
      progress({ ...work, attemptRef: 'try-b', sourceDeviceId: 'dev-other', state: 'receiving', elapsedMs: 4, gaps: 1 });
      env.emitObservation({ ...stream, kind: 'closed', timestamp: 5, businessBytesReceived: 20 });
      env.emitObservation({ ...stream, kind: 'route_changed', timestamp: 6, pathKind: 'direct', businessBytesReceived: 99 });
      const res = await monitor.handle(new Request('http://local/api/yuri/swarm/traffic'), { principal: env.self, signal: new AbortController().signal });
      expect(await res.json()).toMatchObject({
        timeline: [
          { run: 1, work: 1, attempt: 1, state: 'receiving', gaps: 2, elapsedMs: 0 },
          { run: 1, work: 1, attempt: 1, state: 'waiting', waitReason: 'source_lost' },
          { run: 1, work: 1, attempt: 2, sourceChanged: true, gaps: 1 },
        ],
        entries: [{ status: 'completed', transport: 'relay', routes: [
          { attempt: 1, segment: 1, transport: 'direct', bytesReceived: 15 },
          { attempt: 1, segment: 2, transport: 'relay', relayCount: 2, bytesReceived: 5 },
        ] }],
        summary: { activeStreams: 0, bytesReceived: 20 },
      });
    } finally { await monitor.close(); }
  });
  it('YR10 fences a slow read on account change and never replays the previous account observation ring', async () => {
    const env = createStubEnv();
    let release!: () => void;
    let change!: Parameters<NetworkService['onIdentityChange']>[0];
    const accounts = { ...env.accounts,
      onIdentityChange(listener: typeof change) { change = listener; return () => {}; },
      async status() { await new Promise<void>(resolve => { release = resolve; }); return env.accounts.status(); },
    };
    const monitor = await createMonitor({ ...env, accounts, dataDir: await makeTempDir() });
    const request = new Request('http://local/api/yuri/swarm/traffic');
    const signal = new AbortController().signal;
    try {
      env.emitObservation({ streamId: 'private-old', kind: 'ready', timestamp: 0 });
      const pending = monitor.handle(request, { principal: env.self, signal });
      const self = { ...env.self, accountId: 'second' };
      change({ identity: self, previous: env.self, network: null, reason: 'signed_in' });
      release();
      expect((await pending).status).toBe(403);
      const next = await createMonitor({ ...env, accounts, network: { ...env.network, self }, dataDir: await makeTempDir() });
      try {
        const result = next.handle(request, { principal: self, signal });
        release();
        expect(await (await result).text()).not.toContain('private-old');
      } finally { await next.close(); }
    } finally { await monitor.close(); }
  });
  it('reads live stream counters independently of retained history', async () => {
    const env = createStubEnv();
    const sample = { epoch: 'one', at: 1000, sent: 1024, received: 2048, active: 1 };
    const monitor = await createMonitor({ network: { ...env.network, trafficSample: () => sample },
      replica: env.replica, dataDir: await makeTempDir(), accounts: env.accounts });
    try {
      const response = await monitor.handle(new Request('http://local/api/yuri/swarm/traffic?sample=1'),
        { principal: env.self, signal: new AbortController().signal });
      expect(await response.json()).toEqual(sample);
      expect(response.headers.get('cache-control')).toContain('no-store');
    } finally { await monitor.close(); }
  });
  it('returns empty traffic snapshot with zero summary when no streams observed', async () => {
    const dataDir = await makeTempDir();
    const env = createStubEnv();
    const monitor = await createMonitor({
      network: env.network,
      replica: env.replica,
      dataDir,
      accounts: env.accounts,
    });
    try {
      const caller = { principal: env.self, signal: new AbortController().signal };
      const res = await monitor.handle(new Request('http://local/api/yuri/swarm/traffic'), caller);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(await res.json()).toEqual({
        summary: { activeStreams: 0, bytesSent: 0, bytesReceived: 0, retransmits: 0 },
        entries: [],
      });
    } finally {
      await monitor.close();
    }
  });

  it('aggregates YN stream lifecycle, folds dial into ready stream, retains failed dials, and redacts sensitive fields', async () => {
    const dataDir = await makeTempDir();
    let clock = 1_700_000_000_000;
    const env = createStubEnv();
    const monitor = await createMonitor(
      { network: env.network, replica: env.replica, dataDir, accounts: env.accounts },
      { now: () => clock, maxTrafficEntries: 50 },
    );

    try {
      // 1) Successful dial -> ready -> route_changed -> closed
      env.emitObservation({
        streamId: 'dial:inst-desk:offer-1',
        kind: 'selected',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
      });
      clock += 14;
      env.emitObservation({
        streamId: 'stream-10',
        kind: 'ready',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        handshakeMs: 14,
      });
      clock += 50;
      env.emitObservation({
        streamId: 'stream-10',
        kind: 'route_changed',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-desk',
        previousPathKind: 'direct_tcp',
        pathKind: 'relay',
        reason: 'direct_lost',
      });
      clock += 150;
      env.emitObservation({
        streamId: 'stream-10',
        kind: 'closed',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-desk',
        pathKind: 'relay',
        reason: 'ok',
        businessBytesSent: 1024,
        businessBytesReceived: 2048,
        wireBytesSent: 1200,
        wireBytesReceived: 2300,
        retransmits: 1,
      });

      // 2) Failed dial should remain visible as a failed attempt
      clock += 10;
      env.emitObservation({
        streamId: 'dial:inst-fail:offer-2',
        kind: 'selected',
        timestamp: clock,
        service: 'catalog',
        peerAlias: 'dev-offline',
        pathKind: 'direct_tcp',
      });
      clock += 20;
      env.emitObservation({
        streamId: 'dial:inst-fail:offer-2',
        kind: 'closed',
        timestamp: clock,
        service: 'catalog',
        peerAlias: 'dev-offline',
        pathKind: 'direct_tcp',
        reason: 'transportFailedBeforeDispatch',
      });

      // 3) Currently active stream
      clock += 10;
      env.emitObservation({
        streamId: 'stream-11',
        kind: 'ready',
        timestamp: clock,
        service: 'session',
        peerAlias: 'dev-desk',
        pathKind: 'direct_udp',
        handshakeMs: 6,
      });

      // 4) Internal control watch/lease events must not inflate activeStreams
      env.emitObservation({
        streamId: 'watch:catalog',
        kind: 'stale',
        timestamp: clock + 5,
        service: 'catalog',
        reason: 'cursor_expired',
      });

      // 5) Explicit business record with sensitive fields that must be stripped/redacted
      monitor.recordTraffic({
        callId: 'call-prov-9',
        operation: 'provider.open',
        sourceDevice: 'dev-local',
        targetDevice: 'dev-desk',
        transport: 'direct',
        status: 'completed',
        reason: 'fallback after https://secret.example.com/v1/chat Bearer sk-supersecret123 /Users/alice/private.key',
        bytesSent: 512,
        bytesReceived: 1024,
        durationMs: 90,
        startedAt: clock + 20,
        detail: {
          modelTier: 'fast',
          apiKey: 'sk-should-be-dropped',
          prompt: 'secret prompt text',
          token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
          note: 'see /Users/alice/repo/secret.ts',
        },
      });

      const caller = { principal: env.self, signal: new AbortController().signal };
      const res = await monitor.handle(new Request('http://local/api/yuri/swarm/traffic'), caller);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        summary: { activeStreams: number; bytesSent: number; bytesReceived: number; retransmits: number };
        entries: Array<Record<string, unknown>>;
      };

      expect(body.summary).toEqual({
        activeStreams: 1,
        bytesSent: 1024 + 512,
        bytesReceived: 2048 + 1024,
        retransmits: 1,
      });

      // dial:inst-desk:offer-1 was folded into stream-10, not duplicated
      expect(body.entries.some((e) => e.callId === 'dial:inst-desk:offer-1')).toBe(false);

      const stream10 = body.entries.find((e) => e.callId === 'stream-10');
      expect(stream10).toMatchObject({
        callId: 'stream-10',
        operation: 'provider.stream',
        sourceDevice: 'Local Mac',
        targetDevice: 'Studio Desktop',
        transport: 'relay',
        status: 'completed',
        bytesSent: 1024,
        bytesReceived: 2048,
        retransmits: 1,
        firstByteMs: 14,
        durationMs: 214,
        detail: {
          service: 'provider',
          previousTransport: 'direct',
          wireBytesSent: 1200,
          wireBytesReceived: 2300,
        },
      });

      const failedDial = body.entries.find((e) => e.callId === 'dial:inst-fail:offer-2');
      expect(failedDial).toMatchObject({
        status: 'failed',
        reason: 'transportFailedBeforeDispatch',
      });

      const active = body.entries.find((e) => e.callId === 'stream-11');
      expect(active).toMatchObject({
        status: 'active',
        transport: 'udp',
        firstByteMs: 6,
      });

      const biz = body.entries.find((e) => e.callId === 'call-prov-9');
      expect(biz).toBeDefined();
      const serialized = JSON.stringify(biz);
      expect(serialized).not.toContain('secret.example.com');
      expect(serialized).not.toContain('sk-supersecret123');
      expect(serialized).not.toContain('sk-should-be-dropped');
      expect(serialized).not.toContain('secret prompt text');
      expect(serialized).not.toContain('/Users/alice');
      expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect((biz!.detail as Record<string, unknown>).modelTier).toBe('fast');

      // Query limit works
      const limitedRes = await monitor.handle(new Request('http://local/api/yuri/swarm/traffic?limit=2'), caller);
      const limitedBody = (await limitedRes.json()) as { entries: unknown[] };
      expect(limitedBody.entries.length).toBe(2);
    } finally {
      await monitor.close();
    }
  });

  it('treats Tandem normal close reason="closed" as completed while preserving traffic counters and keeping real failures failed', async () => {
    const dataDir = await makeTempDir();
    let clock = 1_700_000_050_000;
    const env = createStubEnv({
      offersByService: {
        folio: [
          {
            id: 'offer-desk-folio',
            service: 'folio',
            instanceId: 'inst-desk',
            deviceId: 'dev-desk',
            revision: 'rev-1',
            expiresAt: clock + 60_000,
            metadata: {},
          },
        ],
        catalog: [
          {
            id: 'offer-desk-catalog',
            service: 'catalog',
            instanceId: 'inst-desk',
            deviceId: 'dev-desk',
            revision: 'rev-1',
            expiresAt: clock + 60_000,
            metadata: {},
          },
        ],
        session: [
          {
            id: 'offer-desk-session',
            service: 'session',
            instanceId: 'inst-desk',
            deviceId: 'dev-desk',
            revision: 'rev-1',
            expiresAt: clock + 60_000,
            metadata: {},
          },
        ],
      },
    });
    const monitor = await createMonitor(
      { network: env.network, replica: env.replica, dataDir, accounts: env.accounts },
      { now: () => clock, maxTrafficEntries: 50 },
    );

    try {
      // 1) Pure Tandem SDK normal close (reason: 'closed')
      env.emitObservation({
        streamId: 'stream-clean-1',
        kind: 'ready',
        timestamp: clock,
        service: 'folio',
        peerAlias: 'dev-desk',
        pathKind: 'local',
        handshakeMs: 4,
      });
      clock += 12;
      env.emitObservation({
        streamId: 'stream-clean-1',
        kind: 'closed',
        timestamp: clock,
        service: 'folio',
        peerAlias: 'dev-desk',
        pathKind: 'local',
        reason: 'closed',
        businessBytesSent: 137,
        businessBytesReceived: 16_160,
        wireBytesSent: 164,
        wireBytesReceived: 16_187,
        retransmits: 0,
      });

      // 2) Dual-emit order: adapter emits 'ok' synchronously, then Tandem SDK observe() drains late 'ready' (zeros) + 'closed'
      clock += 10;
      env.emitObservation({
        streamId: 'stream-dual-ok',
        kind: 'ready',
        timestamp: clock,
        service: 'folio',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        handshakeMs: 5,
      });
      clock += 8;
      env.emitObservation({
        streamId: 'stream-dual-ok',
        kind: 'closed',
        timestamp: clock,
        service: 'folio',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        reason: 'ok',
        businessBytesSent: 500,
        businessBytesReceived: 1000,
        wireBytesSent: 540,
        wireBytesReceived: 1040,
      });
      // Late SDK-polled ready event carrying zero counters must NOT wipe out bytes or reopen stream
      clock += 20;
      env.emitObservation({
        streamId: 'stream-dual-ok',
        kind: 'ready',
        timestamp: clock - 28,
        service: 'folio',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        businessBytesSent: 0,
        businessBytesReceived: 0,
        wireBytesSent: 0,
        wireBytesReceived: 0,
        retransmits: 0,
      });
      // Trailing SDK finishClose('closed') event
      env.emitObservation({
        streamId: 'stream-dual-ok',
        kind: 'closed',
        timestamp: clock - 20,
        service: 'folio',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        reason: 'closed',
        businessBytesSent: 540,
        businessBytesReceived: 1040,
        wireBytesSent: 620,
        wireBytesReceived: 1120,
        retransmits: 0,
      });

      // 3a) Real error followed by trailing Tandem stream.close() ('closed') MUST stay failed and keep byte counts + degraded health
      clock += 10;
      env.emitObservation({
        streamId: 'stream-err-then-close',
        kind: 'ready',
        timestamp: clock,
        service: 'catalog',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
      });
      clock += 15;
      env.emitObservation({
        streamId: 'stream-err-then-close',
        kind: 'closed',
        timestamp: clock,
        service: 'catalog',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        reason: 'denied',
        businessBytesSent: 80,
        businessBytesReceived: 0,
        wireBytesSent: 96,
        wireBytesReceived: 0,
      });
      clock += 20;
      env.emitObservation({
        streamId: 'stream-err-then-close',
        kind: 'closed',
        timestamp: clock,
        service: 'catalog',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        reason: 'closed',
        businessBytesSent: 96,
        businessBytesReceived: 32,
        wireBytesSent: 128,
        wireBytesReceived: 64,
        retransmits: 1,
      });

      // 3b) Revoked stream followed by trailing 'closed' MUST stay failed with original reason and unavailable health
      clock += 10;
      env.emitObservation({
        streamId: 'stream-revoked-then-close',
        kind: 'ready',
        timestamp: clock,
        service: 'session',
        peerAlias: 'dev-desk',
        pathKind: 'relay',
      });
      clock += 5;
      env.emitObservation({
        streamId: 'stream-revoked-then-close',
        kind: 'revoked',
        timestamp: clock,
        service: 'session',
        peerAlias: 'dev-desk',
        pathKind: 'relay',
        reason: 'device_revoked',
      });
      clock += 20;
      env.emitObservation({
        streamId: 'stream-revoked-then-close',
        kind: 'closed',
        timestamp: clock,
        service: 'session',
        peerAlias: 'dev-desk',
        pathKind: 'relay',
        reason: 'closed',
        businessBytesSent: 40,
        businessBytesReceived: 10,
      });

      // 4) Out-of-order error: SDK 'closed' drained before adapter's 'delivery_unknown' MUST end as failed
      clock += 10;
      env.emitObservation({
        streamId: 'stream-close-then-err',
        kind: 'ready',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
      });
      clock += 10;
      env.emitObservation({
        streamId: 'stream-close-then-err',
        kind: 'closed',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        reason: 'closed',
        businessBytesSent: 200,
        businessBytesReceived: 50,
      });
      clock += 2;
      env.emitObservation({
        streamId: 'stream-close-then-err',
        kind: 'closed',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-desk',
        pathKind: 'direct_tcp',
        reason: 'delivery_unknown',
        businessBytesSent: 200,
        businessBytesReceived: 50,
      });

      // 5) Real abnormal close reasons must ALWAYS be marked failed
      const abnormalReasons = [
        'cancelled',
        'delivery_unknown',
        'protocol_error',
        'relay_transit_disabled',
        'connection_reset',
        'revoked',
      ];
      for (const reason of abnormalReasons) {
        clock += 5;
        env.emitObservation({
          streamId: `stream-fail-${reason}`,
          kind: 'closed',
          timestamp: clock,
          service: 'provider',
          peerAlias: 'dev-desk',
          pathKind: 'direct_tcp',
          reason,
          businessBytesSent: 10,
          businessBytesReceived: 5,
        });
      }

      // 6) Failed dial closing with reason: 'closed' must STILL be marked failed (a dial never closes cleanly without ready)
      clock += 5;
      env.emitObservation({
        streamId: 'dial:inst-closed:offer-9',
        kind: 'selected',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-offline',
        pathKind: 'direct_tcp',
      });
      clock += 5;
      env.emitObservation({
        streamId: 'dial:inst-closed:offer-9',
        kind: 'closed',
        timestamp: clock,
        service: 'provider',
        peerAlias: 'dev-offline',
        pathKind: 'direct_tcp',
        reason: 'closed',
      });

      const caller = { principal: env.self, signal: new AbortController().signal };
      const trafficRes = await monitor.handle(new Request('http://local/api/yuri/swarm/traffic'), caller);
      expect(trafficRes.status).toBe(200);
      const trafficBody = (await trafficRes.json()) as {
        summary: { activeStreams: number; bytesSent: number; bytesReceived: number; retransmits: number };
        entries: Array<Record<string, unknown>>;
      };

      const byId = new Map(trafficBody.entries.map((e) => [e.callId as string, e]));

      expect(byId.get('stream-clean-1')).toMatchObject({
        status: 'completed',
        bytesSent: 137,
        bytesReceived: 16_160,
        retransmits: 0,
        detail: {
          service: 'folio',
          wireBytesSent: 164,
          wireBytesReceived: 16_187,
        },
      });
      expect(byId.get('stream-clean-1')!.reason).toBeUndefined();

      expect(byId.get('stream-dual-ok')).toMatchObject({
        status: 'completed',
        bytesSent: 540,
        bytesReceived: 1040,
        retransmits: 0,
        detail: {
          service: 'folio',
          wireBytesSent: 620,
          wireBytesReceived: 1120,
        },
      });
      expect(byId.get('stream-dual-ok')!.reason).toBeUndefined();

      expect(byId.get('stream-err-then-close')).toMatchObject({
        status: 'failed',
        reason: 'denied',
        bytesSent: 96,
        bytesReceived: 32,
        retransmits: 1,
        detail: {
          service: 'catalog',
          wireBytesSent: 128,
          wireBytesReceived: 64,
        },
      });

      expect(byId.get('stream-revoked-then-close')).toMatchObject({
        status: 'failed',
        reason: 'device_revoked',
        bytesSent: 40,
        bytesReceived: 10,
      });

      expect(byId.get('stream-close-then-err')).toMatchObject({
        status: 'failed',
        reason: 'delivery_unknown',
        bytesSent: 200,
        bytesReceived: 50,
      });

      for (const reason of abnormalReasons) {
        expect(byId.get(`stream-fail-${reason}`)).toMatchObject({
          status: 'failed',
          reason,
          bytesSent: 10,
          bytesReceived: 5,
        });
      }

      expect(byId.get('dial:inst-closed:offer-9')).toMatchObject({
        status: 'failed',
        reason: 'closed',
      });

      expect(trafficBody.summary).toEqual({
        activeStreams: 0,
        bytesSent: 137 + 540 + 96 + 40 + 200 + abnormalReasons.length * 10,
        bytesReceived: 16_160 + 1040 + 32 + 10 + 50 + abnormalReasons.length * 5,
        retransmits: 1,
      });

      // Verify /services health reflects clean folio closes as healthy, while failed catalog/session are NOT healed by trailing 'closed'
      const servicesRes = await monitor.handle(new Request('http://local/api/yuri/swarm/services'), caller);
      expect(servicesRes.status).toBe(200);
      const servicesBody = (await servicesRes.json()) as {
        services: Array<{ service: string; deviceId: string; health: string }>;
      };
      expect(servicesBody.services.find((s) => s.service === 'folio' && s.deviceId === 'dev-desk')?.health).toBe('healthy');
      expect(servicesBody.services.find((s) => s.service === 'catalog' && s.deviceId === 'dev-desk')?.health).toBe('degraded');
      expect(servicesBody.services.find((s) => s.service === 'session' && s.deviceId === 'dev-desk')?.health).toBe('unavailable');
    } finally {
      await monitor.close();
    }
  });
});

describe('swarm monitor — Slice 3: sync status, policy persistence, confirmation gate & rollback', () => {
  it('reports first import before idle without masking offline or paused state', async () => {
    const offers: Offer[] = [];
    const env = createStubEnv({ offersByService: { folio: offers } });
    let ready = false;
    const monitor = await createMonitor({ network: env.network, replica: env.replica, dataDir: await makeTempDir(),
      accounts: env.accounts, isMirrorReady: () => ready });
    const caller = { principal: env.self, signal: new AbortController().signal };
    const status = async () => (await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller)).json();
    try {
      expect(await status()).toMatchObject({ state: 'offline', mirrorReady: false });
      offers.push({ id: 'peer', service: 'folio', deviceId: 'dev-desk', instanceId: 'inst-desk',
        revision: 'r1', expiresAt: Date.now() + 60000, metadata: {} });
      expect(await status()).toMatchObject({ state: 'syncing', mirrorReady: false });
      ready = true;
      expect(await status()).toMatchObject({ state: 'idle', mirrorReady: true });
      ready = false;
      const pause = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/policy', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paused: true }),
      }), caller);
      expect(pause.ok).toBe(true);
      expect(await status()).toMatchObject({ state: 'paused', mirrorReady: false });
    } finally { await monitor.close(); }
  });

  it('computes real sync status from replica scopes, vectors, byte estimates, active syncs, gaps and offline peers', async () => {
    const dataDir = await makeTempDir();
    let clock = 1_700_000_100_000;
    const catValue = JSON.stringify({ title: 'Order Service' });
    const cfgValue = JSON.stringify({ version: 1 });
    const env = createStubEnv({
      status: {
        available: true,
        connected: true,
        self: makeIdentity('dev-local', 'inst-local'),
        devices: [
          { deviceId: 'dev-local', name: 'Local Mac', online: true, services: ['folio', 'catalog'] },
          { deviceId: 'dev-desk', name: 'Studio Desktop', online: true, services: ['folio'] },
          { deviceId: 'dev-laptop', name: 'Travel Laptop', online: false, services: ['folio'] },
        ],
      },
      offersByService: {
        folio: [
          {
            id: 'folio-desk',
            service: 'folio',
            instanceId: 'inst-desk',
            deviceId: 'dev-desk',
            revision: 'r1',
            expiresAt: clock + 60_000,
            metadata: { contract: 'folio.replication/1' },
          },
        ],
      },
      scopes: {
        catalog: {
          entries: [['project/1', [catValue]]],
          vector: { 'dev-local:inst-local': 3, 'dev-desk:inst-desk': 2 },
        },
        'config:acct-test:yuri': {
          entries: [['doc', [cfgValue]]],
          vector: { 'dev-local:inst-local': 1 },
        },
        'transcript:sid-1': {
          entries: [['turn/1', ['large transcript body should not be hosted']]],
          vector: { 'dev-local:inst-local': 1 },
        },
      },
    });

    const monitor = await createMonitor(
      { network: env.network, replica: env.replica, dataDir, accounts: env.accounts },
      { now: () => clock },
    );

    try {
      const caller = { principal: env.self, signal: new AbortController().signal };
      const res1 = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller);
      expect(res1.status).toBe(200);
      expect(res1.headers.get('cache-control')).toContain('no-store');
      const status1 = (await res1.json()) as Record<string, unknown>;

      const expectedBytes =
        Buffer.byteLength('project/1', 'utf8') +
        Buffer.byteLength(catValue, 'utf8') +
        Buffer.byteLength('doc', 'utf8') +
        Buffer.byteLength(cfgValue, 'utf8');

      expect(status1).toMatchObject({
        state: 'idle',
        paused: false,
        allowRelayTransit: true,
        hosted: {
          enabled: false,
          confirmed: false,
          hostedScopes: ['catalog', 'config:acct-test:yuri'],
          estimatedBytes: expectedBytes,
        },
        missingSources: ['Travel Laptop'],
      });
      expect(status1.lastSyncedAt).toBeUndefined();

      // Active sync marks overall and target scope as syncing
      const endSync = monitor.beginSync('catalog');
      const syncingRes = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller);
      const syncingBody = (await syncingRes.json()) as {
        state: string;
        scopes: Array<{ scope: string; state: string }>;
      };
      expect(syncingBody.state).toBe('syncing');
      expect(syncingBody.scopes.find((s) => s.scope === 'catalog')?.state).toBe('syncing');
      endSync();

      // Recording a successful sync updates lastSyncedAt, scope state, and appends a sanitized folio.sync traffic entry
      clock += 500;
      monitor.recordSyncResult(
        {
          peersAttempted: 1,
          peersSucceeded: 1,
          peersSkippedUnauthorized: 0,
          pulledOps: 2,
          pushedOps: 1,
          results: [
            {
              peerInstanceId: 'inst-desk',
              peerDeviceId: 'dev-desk',
              ok: true,
              pulledOps: 2,
              pushedOps: 1,
              scopesSynced: ['catalog'],
              gaps: [],
            },
          ],
        },
        { scope: 'catalog', startedAt: clock - 120, finishedAt: clock, trigger: 'manual' },
      );

      const syncedRes = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller);
      const syncedBody = (await syncedRes.json()) as {
        lastSyncedAt?: number;
        scopes: Array<{ scope: string; state: string; appliedEntries?: number; totalEntries?: number; lastSyncedAt?: number }>;
      };
      expect(syncedBody.lastSyncedAt).toBe(clock);
      expect(syncedBody.scopes.find((s) => s.scope === 'catalog')).toMatchObject({
        scope: 'catalog',
        state: 'synced',
        appliedEntries: 5,
        totalEntries: 5,
        lastSyncedAt: clock,
      });

      const trafficRes = await monitor.handle(new Request('http://local/api/yuri/swarm/traffic'), caller);
      const trafficBody = (await trafficRes.json()) as { entries: Array<{ operation: string; status: string }> };
      expect(trafficBody.entries.some((e) => e.operation === 'folio.sync' && e.status === 'completed')).toBe(true);

      // Local write via replica.subscribe marks scope pending with real remainingBytes
      env.emitReplicaChange('catalog', ['project/1']);
      const pendingRes = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller);
      const pendingBody = (await pendingRes.json()) as {
        scopes: Array<{ scope: string; state: string; remainingBytes?: number }>;
      };
      expect(pendingBody.scopes.find((s) => s.scope === 'catalog')).toMatchObject({
        state: 'pending',
        remainingBytes: Buffer.byteLength('project/1', 'utf8') + Buffer.byteLength(catValue, 'utf8'),
      });

      // Recording a gap marks scope stale and exposes missing entry count
      clock += 300;
      monitor.recordSyncResult(
        {
          peersAttempted: 1,
          peersSucceeded: 1,
          peersSkippedUnauthorized: 0,
          pulledOps: 0,
          pushedOps: 0,
          results: [
            {
              peerInstanceId: 'inst-desk',
              peerDeviceId: 'dev-desk',
              ok: true,
              pulledOps: 0,
              pushedOps: 0,
              scopesSynced: [],
              gaps: [{ scope: 'catalog', missing: [{ actor: 'dev-laptop:inst-lap', fromInclusive: 1, throughInclusive: 4 }] }],
            },
          ],
        },
        { scope: 'catalog', finishedAt: clock, trigger: 'manual' },
      );
      const gapRes = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller);
      const gapBody = (await gapRes.json()) as {
        scopes: Array<{ scope: string; state: string; appliedEntries?: number; totalEntries?: number; reason?: string }>;
      };
      expect(gapBody.scopes.find((s) => s.scope === 'catalog')).toMatchObject({
        state: 'stale',
        appliedEntries: 5,
        totalEntries: 9,
      });
    } finally {
      await monitor.close();
    }
  });

  it('counts only eligible partitions after reconnect and preserves pending writes for a later grant', async () => {
    const env = createStubEnv({ scopes: {
      catalog: { entries: [], vector: { local: 1 } },
      usage: { entries: [['local', ['1']]], vector: { local: 1 } },
    } });
    let grant = false;
    const monitor = await createMonitor({ ...env, dataDir: await makeTempDir(),
      canSyncScope: (_device, scope) => scope !== 'usage' || grant });
    const caller = { principal: env.self, signal: new AbortController().signal };
    const scopes = async () => (await (await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller)).json()).scopes;
    const peer = { peerInstanceId: 'inst-desk', peerDeviceId: 'dev-desk', pulledOps: 0, pushedOps: 0, gaps: [] };
    const summary = { peersAttempted: 1, peersSkippedUnauthorized: 0, pushedOps: 0, pulledOps: 0 };
    try {
      env.emitReplicaChange('usage', ['local']);
      monitor.recordSyncResult({ ...summary, peersSucceeded: 0, results: [{ ...peer, ok: false, scopesSynced: [], error: 'Native link unavailable' }] });
      monitor.recordSyncResult({ ...summary, peersSucceeded: 1, results: [{ ...peer, ok: true, scopesSynced: ['catalog'] }] });
      expect(await scopes()).toMatchObject([{ scope: 'catalog', state: 'synced' }]);
      grant = true;
      expect(await scopes()).toMatchObject([{ state: 'synced' }, { scope: 'usage', state: 'pending' }]);
      const failed = { ...peer, ok: false, scopesSynced: [], error: 'timeout' };
      const healthy = { ...peer, peerDeviceId: 'other', ok: true, scopesSynced: ['catalog', 'usage'] };
      for (const results of [[failed, healthy], [healthy, failed]]) {
        monitor.recordSyncResult({ ...summary, peersAttempted: 2, peersSucceeded: 1, results });
        expect(await scopes()).toMatchObject([{ state: 'synced' }, { state: 'synced' }]);
      }
    } finally { await monitor.close(); }
  });

  it('keeps solo-node local writes synced until another joined peer or hosted target exists', async () => {
    const dataDir = await makeTempDir();
    const clock = 1_700_000_150_000;
    const catValue = JSON.stringify({ title: 'Solo Project' });
    const transcriptValue = 'large body excluded from hosted';
    const devices: Array<{ deviceId: string; name: string; online: boolean; services: string[]; pending?: boolean }> = [
      { deviceId: 'dev-local', name: 'Mac mini', online: true, services: ['folio', 'catalog'] },
      { deviceId: 'dev-pending', name: 'Pending Phone', online: true, services: [], pending: true },
    ];
    let failStatus = false;
    const env = createStubEnv({
      status: {
        available: true,
        connected: true,
        self: makeIdentity('dev-local', 'inst-local'),
        devices,
      },
      scopes: {
        catalog: {
          entries: [['project/1', [catValue]]],
          vector: { 'dev-local:inst-local': 1 },
        },
        'transcript:sid-1': {
          entries: [['turn/1', [transcriptValue]]],
          vector: { 'dev-local:inst-local': 1 },
        },
      },
    });
    const origStatus = env.accounts.status;
    env.accounts.status = async () => {
      if (failStatus) throw new Error('status_unavailable');
      return origStatus();
    };

    const monitor = await createMonitor(
      { network: env.network, replica: env.replica, dataDir, accounts: env.accounts, isMirrorReady: () => true },
      {
        now: () => clock,
        hosted: {
          getStatus: async () => ({ reachable: true, mode: 'hosted', v2Enabled: true }),
          enableHosted: async () => ({ reachable: true, mode: 'hosted', v2Enabled: true }),
          disableHosted: async () => ({ mode: 'peer', remoteWritesStopped: true }),
        },
      },
    );

    const caller = { principal: env.self, signal: new AbortController().signal };
    const readStatus = async () =>
      (await (await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller)).json()) as {
        state: string;
        mirrorReady?: boolean;
        scopes: Array<{ scope: string; state: string; remainingBytes?: number }>;
      };

    try {
      // Solo node writes locally (only self + unapproved pending device, hosted disabled) -> scopes remain synced
      env.emitReplicaChange('catalog', ['project/1']);
      env.emitReplicaChange('transcript:sid-1', ['turn/1']);
      const solo = await readStatus();
      expect(solo.state).toBe('idle');
      expect(solo.mirrorReady).toBe(true);
      expect(solo.scopes.find((s) => s.scope === 'catalog')).toMatchObject({ state: 'synced' });
      expect(solo.scopes.find((s) => s.scope === 'catalog')?.remainingBytes).toBeUndefined();
      expect(solo.scopes.find((s) => s.scope === 'transcript:sid-1')).toMatchObject({ state: 'synced' });
      expect(solo.scopes.find((s) => s.scope === 'transcript:sid-1')?.remainingBytes).toBeUndefined();

      // Enabling hosted storage makes hostable scopes pending with preserved dirty bytes, while non-hostable stays synced
      const enableRes = await monitor.handle(
        new Request('http://local/api/yuri/swarm/sync/policy', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
        }),
        caller,
      );
      expect(enableRes.status).toBe(200);
      const hostedPending = await readStatus();
      expect(hostedPending.scopes.find((s) => s.scope === 'catalog')).toMatchObject({
        state: 'pending',
        remainingBytes: Buffer.byteLength('project/1', 'utf8') + Buffer.byteLength(catValue, 'utf8'),
      });
      expect(hostedPending.scopes.find((s) => s.scope === 'transcript:sid-1')).toMatchObject({ state: 'synced' });

      // Disable hosted again -> back to solo synced
      await monitor.handle(
        new Request('http://local/api/yuri/swarm/sync/policy', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hostedEnabled: false }),
        }),
        caller,
      );
      expect((await readStatus()).scopes.find((s) => s.scope === 'catalog')?.state).toBe('synced');

      // Fail-closed when accounts.status() fails: unknown peer topology must not masquerade dirty writes as synced
      failStatus = true;
      const unknownPeerStatus = await readStatus();
      expect(unknownPeerStatus.state).toBe('offline');
      expect(unknownPeerStatus.scopes.find((s) => s.scope === 'catalog')).toMatchObject({
        state: 'pending',
        remainingBytes: Buffer.byteLength('project/1', 'utf8') + Buffer.byteLength(catValue, 'utf8'),
      });
      failStatus = false;

      // Once a second device is approved and joins, preserved local dirty writes become pending for peer sync
      devices.push({ deviceId: 'dev-desk', name: 'Studio Desktop', online: true, services: ['folio'] });
      const withPeer = await readStatus();
      expect(withPeer.scopes.find((s) => s.scope === 'catalog')).toMatchObject({
        state: 'pending',
        remainingBytes: Buffer.byteLength('project/1', 'utf8') + Buffer.byteLength(catValue, 'utf8'),
      });
      expect(withPeer.scopes.find((s) => s.scope === 'transcript:sid-1')).toMatchObject({
        state: 'pending',
        remainingBytes: Buffer.byteLength('turn/1', 'utf8') + Buffer.byteLength(transcriptValue, 'utf8'),
      });
    } finally {
      await monitor.close();
    }
  });

  it('enforces hosted confirmation gate, separates allowRelayTransit/paused, persists across restarts, and rolls back failed hooks', async () => {
    const dataDir = await makeTempDir();
    const clock = 1_700_000_200_000;
    const env = createStubEnv({
      scopes: {
        catalog: { entries: [['k1', ['v1']]], vector: { 'dev-local:inst-local': 1 } },
      },
    });
    const relayChanges: boolean[] = [];
    const pauseChanges: boolean[] = [];
    const policyEvents: Array<{ allowRelayTransit: boolean; paused: boolean }> = [];
    let failPauseHook = false;
    let failEnable = false;

    const monitor = await createMonitor(
      { network: env.network, replica: env.replica, dataDir, accounts: env.accounts },
      {
        now: () => clock,
        onRelayTransitChange: (allowed) => {
          relayChanges.push(allowed);
          if (allowed && failEnable) throw new Error('relay_publish_failed');
        },
        onPauseChange: (paused) => {
          if (failPauseHook) throw new Error('pause_hook_failed');
          pauseChanges.push(paused);
        },
      },
    );
    const unsubPolicy = monitor.onPolicyChange((p) => {
      policyEvents.push({ allowRelayTransit: p.allowRelayTransit, paused: p.paused });
    });

    const caller = { principal: env.self, signal: new AbortController().signal };
    const putPolicy = (body: unknown) =>
      monitor.handle(
        new Request('http://local/api/yuri/swarm/sync/policy', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        caller,
      );

    try {
      // Non-JSON content type rejected with 415
      const nonJson = await monitor.handle(
        new Request('http://local/api/yuri/swarm/sync/policy', {
          method: 'PUT',
          headers: { 'content-type': 'text/plain' },
          body: '{"paused":true}',
        }),
        caller,
      );
      expect(nonJson.status).toBe(415);

      // Invalid payload rejected
      expect((await putPolicy({ paused: 'yes' })).status).toBe(400);

      // First-time hosted enable without hostedConfirmed MUST return 409 with scope & byte summary
      const unconfirmed = await putPolicy({ hostedEnabled: true });
      expect(unconfirmed.status).toBe(409);
      expect(await unconfirmed.json()).toMatchObject({
        code: 'hosted_confirmation_required',
        hostedScopes: ['catalog'],
        estimatedBytes: 4,
      });
      expect(monitor.getPolicy().hostedEnabled).toBe(false);

      // Confirmed hosted enable without configured F6 backend MUST fail honestly with 503
      const noHosted = await putPolicy({ hostedEnabled: true, hostedConfirmed: true });
      expect(noHosted.status).toBe(503);
      expect(await noHosted.json()).toMatchObject({ code: 'hosted_unavailable' });
      expect(monitor.getPolicy().hostedEnabled).toBe(false);
      expect(monitor.getPolicy().hostedConfirmed).toBe(false);

      // allowRelayTransit and paused toggle independently and notify hooks
      const res1 = await putPolicy({ allowRelayTransit: false, paused: true });
      expect(res1.status).toBe(200);
      expect(relayChanges).toEqual([false]);
      expect(pauseChanges).toEqual([true]);
      expect(policyEvents).toEqual([{ allowRelayTransit: false, paused: true }]);

      const syncStatus = (await (await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller)).json()) as Record<string, unknown>;
      expect(syncStatus).toMatchObject({ state: 'paused', paused: true, allowRelayTransit: false });

      // Atomic rollback when a hook fails on a compound update
      failPauseHook = true;
      const failedUpdate = await putPolicy({ allowRelayTransit: true, paused: false });
      expect(failedUpdate.status).toBe(503);
      // Relay hook was called with true, then rolled back to false!
      expect(relayChanges).toEqual([false, true, false]);
      expect(monitor.getPolicy()).toMatchObject({ allowRelayTransit: false, paused: true });
      // The underlying SDK can change its local state before publication fails.
      failEnable = true;
      expect((await putPolicy({ allowRelayTransit: true })).status).toBe(503);
      expect(relayChanges.slice(-2)).toEqual([true, false]);
      expect(monitor.getPolicy().allowRelayTransit).toBe(false);
    } finally {
      unsubPolicy();
      await monitor.close();
    }

    // Reopen from same dataDir -> persisted policy must survive restart
    const reopened = await createMonitor(
      { network: env.network, replica: env.replica, dataDir, accounts: env.accounts },
      { now: () => clock },
    );
    try {
      expect(reopened.getPolicy()).toMatchObject({
        hostedEnabled: false,
        hostedConfirmed: false,
        allowRelayTransit: false,
        paused: true,
      });
    } finally {
      await reopened.close();
    }
  });

  it('reports unavailable/offline honestly when replica closes or account status fails', async () => {
    const dataDir = await makeTempDir();
    const env = createStubEnv({
      offersByService: {
        catalog: [
          {
            id: 'offer-local-cat',
            service: 'catalog',
            instanceId: 'inst-local',
            deviceId: 'dev-local',
            revision: 'rev-1',
            expiresAt: Date.now() + 60_000,
            metadata: {},
          },
        ],
      },
    });
    const failingAccounts: NetworkService = {
      ...env.accounts,
      status: async () => {
        throw new Error('status_ipc_failed');
      },
    };
    const closedReplica: ReplicaInstance = {
      ...env.replica,
      closed: false,
    };

    const monitor = await createMonitor(
      { network: env.network, replica: closedReplica, dataDir, accounts: failingAccounts },
      { hosted: null },
    );
    const caller = { principal: env.self, signal: new AbortController().signal };
    try {
      // /services still returns real offers from network.list even if accounts.status throws
      const svcRes = await monitor.handle(new Request('http://local/api/yuri/swarm/services'), caller);
      expect(svcRes.status).toBe(200);
      const svcBody = (await svcRes.json()) as { services: Array<{ service: string }> };
      expect(svcBody.services.map((s) => s.service)).toEqual(['catalog']);

      // /sync/status does not masquerade status failure as idle when no folio peers exist
      const syncRes = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller);
      expect(syncRes.status).toBe(200);
      expect(await syncRes.json()).toMatchObject({ state: 'offline' });

      // Closed replica reports unavailable
      (closedReplica as { closed: boolean }).closed = true;
      const unavailableRes = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller);
      expect(await unavailableRes.json()).toMatchObject({ state: 'unavailable' });
    } finally {
      await monitor.close();
    }
  });
});

const FOLIO_SERVER_BIN = process.env.YURI_FOLIO_SERVER_BIN ?? '';

async function startRealFolioServer(workDir: string): Promise<{
  url: string;
  adminUrl: string;
  adminToken: string;
  stop: () => Promise<void>;
}> {
  const folioDir = path.join(workDir, 'folio-data');
  const adminToken = crypto.randomBytes(24).toString('hex');
  const adminTokenFile = path.join(workDir, 'admin.token');
  await writeFile(adminTokenFile, `${adminToken}\n`, { mode: 0o600 });

  const child: ChildProcessWithoutNullStreams = spawn(FOLIO_SERVER_BIN, [], {
    env: {
      PATH: process.env.PATH,
      FOLIO_DIR: folioDir,
      FOLIO_HOST: '127.0.0.1',
      FOLIO_PORT: '0',
      FOLIO_ADMIN_HOST: '127.0.0.1',
      FOLIO_ADMIN_PORT: '0',
      FOLIO_ADMIN_TOKEN_FILE: adminTokenFile,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const startup = await new Promise<{ url: string; adminUrl: string }>((resolve, reject) => {
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`folio-server startup timed out: ${errBuf}`));
    }, 10_000);

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        try {
          const parsed = JSON.parse(line) as { url?: string; adminUrl?: string };
          if (parsed.url && parsed.adminUrl) {
            clearTimeout(timer);
            resolve({ url: parsed.url, adminUrl: parsed.adminUrl });
          }
        } catch {
          // Wait for JSON startup line
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errBuf += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`folio-server exited early with code ${code}: ${errBuf}`));
    });
  });

  return {
    url: startup.url,
    adminUrl: startup.adminUrl,
    adminToken,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 3000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

describe('swarm monitor — Slice 4: real F6 Folio Server v2 hosted integration', () => {
  it.skipIf(!existsSync(FOLIO_SERVER_BIN))(
    'enables, queries, downgrades with verified recovery source, and rejects revoked device grants against real folio-server v2',
    async () => {
      const workDir = await makeTempDir();
      const server = await startRealFolioServer(workDir);
      try {
        const space = 'yuri_swarm_f6_test';
        const adminHeaders = {
          authorization: `Bearer ${server.adminToken}`,
          'content-type': 'application/json',
          'x-folio-protocol-version': '2',
        };

        // 1. Provision v2 space starting in peer mode
        const createSpaceRes = await fetch(`${server.adminUrl}/v2/spaces`, {
          method: 'POST',
          headers: { ...adminHeaders, 'idempotency-key': 'create-space-1' },
          body: JSON.stringify({ space, mode: 'peer', maxBytes: 1_048_576 }),
        });
        expect(createSpaceRes.status).toBe(201);

        // 2. Issue per-device v2 grant
        const grantRes = await fetch(`${server.adminUrl}/v2/spaces/${space}/grants`, {
          method: 'POST',
          headers: { ...adminHeaders, 'idempotency-key': 'grant-dev-1' },
          body: JSON.stringify({
            deviceId: 'dev-local',
            actor: 'dev-local:inst-local',
            operations: ['read', 'write', 'checkpoint'],
            scopes: ['*'],
          }),
        });
        expect(grantRes.status).toBe(201);
        const grant = (await grantRes.json()) as { grantId: string; token: string };
        expect(grant.token).toBeTruthy();

        const hostedClient = createFolioHostedClient({
          baseUrl: server.url,
          adminBaseUrl: server.adminUrl,
          space,
          deviceToken: grant.token,
          adminToken: server.adminToken,
          encryptionKey: crypto.randomBytes(32),
        });

        const env = createStubEnv({
          scopes: {
            catalog: { entries: [['p/1', ['hello']]], vector: { 'dev-local:inst-local': 1 } },
          },
        });
        const monitorDir = path.join(workDir, 'monitor');
        const monitor = await createMonitor(
          { network: env.network, replica: env.replica, dataDir: monitorDir, accounts: env.accounts },
          { hosted: hostedClient },
        );

        const caller = { principal: env.self, signal: new AbortController().signal };
        const putPolicy = (body: unknown) =>
          monitor.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }),
            caller,
          );

        try {
          // Unconfirmed enable still blocked by 409
          expect((await putPolicy({ hostedEnabled: true })).status).toBe(409);

          // Confirmed enable transitions real F6 space from peer -> hosted
          const enableRes = await putPolicy({ hostedEnabled: true, hostedConfirmed: true });
          expect(enableRes.status).toBe(200);
          expect(monitor.getPolicy()).toMatchObject({ hostedEnabled: true, hostedConfirmed: true });

          // Upload a real immutable ciphertext block to F6 to verify live usedBytes reflection
          const cipherBytes = Buffer.from('encrypted-small-data-block-payload');
          const blockId = crypto.createHash('sha256').update(cipherBytes).digest('hex');
          const statusNow = await monitor.getHostedStatus();
          expect(statusNow).toMatchObject({ reachable: true, mode: 'hosted', v2Enabled: true });

          const putBlockRes = await fetch(`${server.url}/v2/spaces/${space}/blocks/${blockId}`, {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${grant.token}`,
              'x-folio-kind': 'journal',
              'x-folio-policy-epoch': String(statusNow!.policyEpoch ?? 1),
            },
            body: cipherBytes,
          });
          expect(putBlockRes.status).toBe(201);

          // GET /sync/status reflects real hosted state and never leaks token or baseUrl
          const syncRes = await monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), caller);
          expect(syncRes.status).toBe(200);
          const syncText = await syncRes.text();
          expect(syncText).not.toContain(grant.token);
          expect(syncText).not.toContain(server.adminToken);
          expect(syncText).not.toContain(server.url);
          const syncJson = JSON.parse(syncText) as { hosted: { enabled: boolean; confirmed: boolean; estimatedBytes: number } };
          expect(syncJson.hosted.enabled).toBe(true);
          expect(syncJson.hosted.confirmed).toBe(true);
          expect(syncJson.hosted.estimatedBytes).toBeGreaterThanOrEqual(cipherBytes.byteLength);

          // Disabling hosted transitions real F6 space hosted -> peer with verified local recovery source
          const disableRes = await putPolicy({ hostedEnabled: false });
          expect(disableRes.status).toBe(200);
          expect(monitor.getPolicy().hostedEnabled).toBe(false);
          const afterDisable = await monitor.getHostedStatus();
          expect(afterDisable).toMatchObject({ reachable: true, mode: 'peer' });

          // Revoking the device grant causes future enable to fail honestly without flipping local policy
          const revokeRes = await fetch(`${server.adminUrl}/v2/spaces/${space}/grants/${grant.grantId}`, {
            method: 'DELETE',
            headers: adminHeaders,
          });
          expect(revokeRes.status).toBe(200);

          const afterRevokeEnable = await putPolicy({ hostedEnabled: true });
          expect(afterRevokeEnable.status).toBeGreaterThanOrEqual(400);
          expect(monitor.getPolicy().hostedEnabled).toBe(false);
        } finally {
          await monitor.close();
        }
      } finally {
        await server.stop();
      }
    },
    20_000,
  );
});

const FOLIO_LIB_PATH = process.env.YURI_FOLIO_LIB_PATH ?? '';
const TANDEM_SDK_PATH = process.env.YURI_TANDEM_SDK_PATH ?? '';
const TANDEM_LIB_PATH = process.env.YURI_TANDEM_NATIVE_LIB ?? process.env.TANDEM_SDK_LIB_PATH ?? '';
const HAS_REAL_STACK =
  existsSync(FOLIO_LIB_PATH) && existsSync(TANDEM_SDK_PATH) && existsSync(TANDEM_LIB_PATH);

describe('swarm monitor — Slice 5: real YR + real YN + Effect v4 integration', () => {
  it('manages monitor lifecycle via Effect v4 SwarmMonitorLayer', async () => {
    const dataDir = await makeTempDir();
    const env = createStubEnv();
    let capturedFeature: { handle: (req: Request, caller: { principal: Identity; signal: AbortSignal }) => Promise<Response> } | null = null;

    const status = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const monitor = yield* SwarmMonitor;
          capturedFeature = monitor;
          const res = yield* Effect.promise(() =>
            monitor.handle(new Request('http://local/api/yuri/swarm/sync/status'), {
              principal: env.self,
              signal: new AbortController().signal,
            }),
          );
          return res.status;
        }).pipe(
          Effect.provide(
            SwarmMonitorLayer({
              network: env.network,
              replica: env.replica,
              dataDir,
              accounts: env.accounts,
            }),
          ),
        ),
      ),
    );

    expect(status).toBe(200);
    // After Effect Scope closes, monitor is cleanly closed
    const afterClose = await capturedFeature!.handle(new Request('http://local/api/yuri/swarm/services'), {
      principal: env.self,
      signal: new AbortController().signal,
    });
    expect(afterClose.status).toBe(503);
  });

  it.skipIf(!HAS_REAL_STACK)(
    'YR10 integrates with real Tandem NetworkService (YN), real permissions wrapper, and real Folio libfolio Replica (YR)',
    async () => {
      const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(TANDEM_SDK_PATH).href)) as {
        TandemDirectoryServer: {
          start(opts: { allowSelfRegistration?: boolean; host: string; port: number; nativeLibPath: string }): Promise<{
            directoryUrl: string;
            relayUrl: string;
            issuerId: string;
            close(): Promise<void>;
          }>;
        };
      };

      const directoryServer = await sdkMod.TandemDirectoryServer.start({ allowSelfRegistration: true, host: '127.0.0.1', port: 0, nativeLibPath: TANDEM_LIB_PATH });
      const dirA = await makeTempDir();
      const dirB = await makeTempDir();

      const svcA = createNetworkService({
        dataDir: path.join(dirA, 'net'),
        appId: 'yuri',
        deviceName: 'Monitor-Node-A',
        sdkModulePath: TANDEM_SDK_PATH,
        nativeLibraryPath: TANDEM_LIB_PATH,
        profile: {
          directoryUrl: directoryServer.directoryUrl,
          relayUrl: directoryServer.relayUrl,
          issuerId: directoryServer.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: ['folio'] },
      });

      const svcB = createNetworkService({
        dataDir: path.join(dirB, 'net'),
        appId: 'yuri',
        deviceName: 'Monitor-Node-B',
        sdkModulePath: TANDEM_SDK_PATH,
        nativeLibraryPath: TANDEM_LIB_PATH,
        profile: {
          directoryUrl: directoryServer.directoryUrl,
          relayUrl: directoryServer.relayUrl,
          issuerId: directoryServer.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: ['folio'] },
      });

      let policyA: Awaited<ReturnType<typeof openDevicePolicies>> | null = null;
      let policyB: Awaited<ReturnType<typeof openDevicePolicies>> | null = null;
      let replicaA: ReplicaInstance | null = null;
      let replicaB: ReplicaInstance | null = null;
      let monitorA: Awaited<ReturnType<typeof createMonitor>> | null = null;

      try {
        // Real Tandem account registration & device approval
        const regA = await svcA.account.register({ accountId: 'monitor-e2e-acct', displayName: 'Monitor-Node-A' });
        const signInB = await svcB.account.signIn({
          accountId: 'monitor-e2e-acct',
          networkId: regA.networkId,
          displayName: 'Monitor-Node-B',
        });
        expect(signInB.state).toBe('pending');
        await svcA.account.approve({
          joinRequestId: signInB.joinRequest!.requestId,
          expectedEpoch: regA.membershipEpoch,
        });
        const claimB = await svcB.account.claimDecision({ joinRequestId: signInB.joinRequest!.requestId });
        expect(claimB.state).toBe('active');

        const netA = svcA.requireNetwork();
        const netB = svcB.requireNetwork();

        // Wrap both networks with real permissions.ts policy layer
        policyA = await openDevicePolicies(path.join(dirA, 'perm'), netA);
        policyB = await openDevicePolicies(path.join(dirB, 'perm'), netB);

        // Start real YR Replicas backed by real Blood libfolio.dylib
        replicaA = await createReplica({
          network: policyA.network,
          dataDir: path.join(dirA, 'rep'),
          folioLibPath: FOLIO_LIB_PATH,
          syncIntervalMs: 0,
          authorizePeer: () => true,
        });
        replicaB = await createReplica({
          network: policyB.network,
          dataDir: path.join(dirB, 'rep'),
          folioLibPath: FOLIO_LIB_PATH,
          syncIntervalMs: 0,
          authorizePeer: () => true,
        });

        await netA.flushPublications();
        await netB.flushPublications();
        await netA.syncService('folio');
        await netB.syncService('folio');

        monitorA = await createMonitor({
          network: policyA.network,
          replica: replicaA,
          dataDir: path.join(dirA, 'mon'),
          accounts: svcA,
        });
        const detach = replicaA.onDiagnostic?.(monitorA.recordReplicaProgress);

        // Real write on Node A -> real Folio replication sync to Node B
        await replicaA.write('catalog', [{ key: 'project/alpha', value: JSON.stringify({ name: 'Alpha' }) }]);

        const callerA = { principal: netA.self, signal: new AbortController().signal };
        const endSync = monitorA.beginSync('catalog');
        const syncStart = Date.now();
        const summary = await replicaA.sync('catalog');
        endSync();
        monitorA.recordSyncResult(summary, {
          scope: 'catalog',
          startedAt: syncStart,
          finishedAt: Date.now(),
          trigger: 'manual',
        });

        expect(summary.peersAttempted).toBeGreaterThanOrEqual(1);
        expect(summary.peersSucceeded, summary.results.map(peer => peer.error).join(', ')).toBeGreaterThanOrEqual(1);
        expect(replicaB.get('catalog', 'project/alpha')).toEqual([JSON.stringify({ name: 'Alpha' })]);

        // Wait briefly for Tandem SDK's async observe() loop (20ms poll) to drain native finishClose('closed') events
        const drainDeadline = Date.now() + 1000;
        while (Date.now() < drainDeadline) {
          if (svcA.getObservations().some((e) => e.service === 'folio' && e.kind === 'closed' && e.reason === 'closed')) {
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(
          svcA.getObservations().some((e) => e.service === 'folio' && e.kind === 'closed' && e.reason === 'closed'),
        ).toBe(true);

        // Verify GET /services sees real local & remote folio offers with real device names
        const servicesRes = await monitorA.handle(new Request('http://local/api/yuri/swarm/services'), callerA);
        expect(servicesRes.status).toBe(200);
        const servicesBody = (await servicesRes.json()) as {
          services: Array<{ service: string; deviceId: string; deviceName?: string; transport: string; health: string }>;
        };
        const folioOffers = servicesBody.services.filter((s) => s.service === 'folio');
        expect(folioOffers.some((o) => o.deviceId === netA.self.deviceId && o.transport === 'local')).toBe(true);
        expect(
          folioOffers.some(
            (o) =>
              o.deviceId === netB.self.deviceId &&
              o.deviceName === 'Monitor-Node-B' &&
              o.health === 'healthy',
          ),
        ).toBe(true);

        // Verify GET /traffic has real observed Tandem streams + folio.sync entry, all normal folio.stream closes completed with real byte counts
        const trafficRes = await monitorA.handle(new Request('http://local/api/yuri/swarm/traffic'), callerA);
        expect(trafficRes.status).toBe(200);
        const trafficBody = (await trafficRes.json()) as {
          summary: { activeStreams: number; bytesSent: number; bytesReceived: number; retransmits: number };
          entries: Array<{ operation: string; status: string; reason?: string; bytesSent?: number; bytesReceived?: number }>;
        };
        expect(trafficBody.summary.activeStreams).toBe(0);
        expect(trafficBody.summary.bytesSent).toBeGreaterThan(0);
        expect(trafficBody.summary.bytesReceived).toBeGreaterThan(0);
        expect(trafficBody.entries.some((e) => e.operation === 'folio.sync' && e.status === 'completed')).toBe(true);
        const folioStreams = trafficBody.entries.filter((e) => e.operation === 'folio.stream');
        expect(folioStreams.length).toBeGreaterThan(0);
        expect(folioStreams.every((e) => e.status === 'completed' && e.reason !== 'closed')).toBe(true);
        expect(folioStreams.some((e) => (e.bytesSent ?? 0) > 0 && (e.bytesReceived ?? 0) > 0)).toBe(true);
        const report = await (await monitorA.handle(new Request('http://local/api/yuri/swarm/traffic?export=1'), callerA)).json() as {
          timeline: { state: string; run: number }[]; entries: { routes?: unknown[] }[];
        };
        detach?.();
        const completed = report.timeline.find(step => step.state === 'completed');
        expect(completed).toBeDefined();
        expect(report.timeline.filter(step => step.run === completed?.run).map(step => step.state)).toEqual(['started', 'completed']);
        expect(report.entries.some(entry => entry.routes?.length)).toBe(true);
        const portable = JSON.stringify(report);
        for (const secret of [netA.self.deviceId, netB.self.deviceId, netA.self.accountId, 'project/alpha', 'Alpha', 'Monitor-Node-B']) {
          expect(portable.includes(secret)).toBe(false);
        }

        // Verify GET /sync/status shows real synced catalog scope, real vector & estimatedBytes
        const syncStatusRes = await monitorA.handle(new Request('http://local/api/yuri/swarm/sync/status'), callerA);
        expect(syncStatusRes.status).toBe(200);
        const syncStatusBody = (await syncStatusRes.json()) as {
          state: string;
          lastSyncedAt?: number;
          hosted: { enabled: boolean; hostedScopes: string[]; estimatedBytes: number };
          scopes: Array<{ scope: string; state: string; appliedEntries?: number; totalEntries?: number; vector?: Record<string, number> }>;
        };
        expect(syncStatusBody.state).toBe('idle');
        expect(syncStatusBody.lastSyncedAt).toBeGreaterThan(0);
        expect(syncStatusBody.hosted.hostedScopes).toContain('catalog');
        expect(syncStatusBody.hosted.estimatedBytes).toBeGreaterThan(0);
        expect(syncStatusBody.scopes.find((s) => s.scope === 'catalog')).toMatchObject({
          scope: 'catalog',
          state: 'synced',
          appliedEntries: 1,
          totalEntries: 1,
        });
      } finally {
        await monitorA?.close();
        await replicaA?.close();
        await replicaB?.close();
        policyA?.close();
        policyB?.close();
        await svcA.close();
        await svcB.close();
        await directoryServer.close();
      }
    },
    30_000,
  );
});
