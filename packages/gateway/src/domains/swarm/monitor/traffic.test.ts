import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createNetworkService } from '../network/index.ts';
import { ReplicaDiagnostics } from '../replica/diagnostics.ts';
import { TrafficTracker } from './traffic.ts';

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'swarm-monitor-traffic-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('swarm monitor — TrafficTracker normal close vs real failures (Defect 3)', () => {
  it('YR10 preserves Tandem routing reasons but never forwards arbitrary observer text as a route label', () => {
    const tracker = new TrafficTracker({ selfDeviceId: 'local' });
    const reasons = ['no_exit', 'over_quota', 'hold_down', 'insufficient_samples', 'policy_denied', 'lower_cost', 'stale', 'failed'];
    for (const [i, reason] of [...reasons, 'private_diagnostic', '__proto__'].entries()) {
      tracker.ingestObservation({ streamId: `s${i}`, timestamp: i, kind: 'route_evaluated', reason });
    }
    const entries = tracker.snapshot(new Map()).entries;
    expect(entries.map(row => row.routes?.[0]?.reason).reverse()).toEqual([...reasons, undefined, undefined]);
  });
  it('YR10 prefers the verified stream association over the independent SDK attempt counter', () => {
    const tracker = new TrafficTracker({ selfDeviceId: 'local' });
    tracker.ingestObservation({ streamId: 's', kind: 'ready', service: 'folio', timestamp: 0 });
    tracker.ingestObservation({ streamId: 's', kind: 'route_evaluated', decision: 'adopted', attemptRef: 'sdk-attempt', timestamp: 1 });
    tracker.recordReplicaProgress({ runRef: 'run', workRef: 'work', streamId: 's', attemptRef: 'lease',
      scopeClass: 'body', state: 'receiving', elapsedMs: 1 });
    const snapshot = tracker.snapshot(new Map());
    expect(snapshot.timeline?.[0]?.attempt).toBe(1);
    expect(snapshot.entries[0]?.routes?.at(-1)?.attempt).toBe(1);
  });

  it('YR10 links multiplexed reads by stream without crediting all bytes to the last attempt', () => {
    const tracker = new TrafficTracker({ selfDeviceId: 'local' });
    tracker.ingestObservation({ streamId: 'shared', kind: 'ready', timestamp: 0, businessBytesReceived: 24 });
    for (const ref of ['first', 'second']) tracker.recordReplicaProgress({ runRef: 'r', workRef: ref, streamId: 'shared',
      attemptRef: ref, transferRef: ref, scopeClass: 'body', state: 'receiving', elapsedMs: 1 });
    const snapshot = tracker.snapshot(new Map());
    expect(snapshot.timeline).toMatchObject([{ attempt: 1, stream: 1, transfer: 1 }, { attempt: 2, stream: 1, transfer: 2 }]);
    expect(snapshot.entries[0]?.routes?.[0]).toMatchObject({ stream: 1, bytesReceived: 24 });
    expect(snapshot.entries[0]?.routes?.[0]?.attempt).toBeUndefined();
  });
  it('YR10 evaluates a candidate without counting or selecting its path and preserves evidence through dial folding', () => {
    const tracker = new TrafficTracker({ selfDeviceId: 'local' });
    const dial = { streamId: 'dial:one', service: 'folio', peerAlias: 'p', timestamp: 0 };
    tracker.ingestObservation({ ...dial, kind: 'selected' });
    tracker.ingestObservation({ ...dial, kind: 'route_evaluated', decision: 'predicted', candidateCount: 2, routeRef: 'temp', attemptRef: 'a', goal: 'bulk' });
    const stream = { ...dial, streamId: 's' };
    tracker.ingestObservation({ ...stream, kind: 'ready', pathKind: 'direct', businessBytesReceived: 12 });
    tracker.ingestObservation({ ...stream, kind: 'route_evaluated', decision: 'retained', pathKind: 'relay', reason: 'stale', businessBytesReceived: 999 });
    const actual = tracker.snapshot(new Map());
    expect(actual.entries).toMatchObject([{ transport: 'direct', bytesReceived: 12,
      routes: [{ route: 1, attempt: 1, segment: 1, transport: 'direct', decision: 'retained', candidateCount: 2, reason: 'stale' }] }]);
    expect(actual.entries[0]?.reason).toBeUndefined();
    tracker.ingestObservation({ ...stream, streamId: 'failed', kind: 'route_evaluated', decision: 'rejected', reason: 'policy_denied', pathKind: 'relay' });
    expect(tracker.snapshot(new Map()).entries.find(entry => entry.callId === 'failed')).toMatchObject({ status: 'failed', transport: 'unknown' });
  });
  it.each(Array.from({ length: process.env.YURI_SWARM_NIGHTLY === '1' ? 1000 : 32 }, (_, i) => i))('YR10 seed %i keeps one terminal across close/sample races and rejects late route evidence', seed => {
    const tracker = new TrafficTracker({ selfDeviceId: 'local' });
    const stream = { streamId: 's', peerAlias: 'd', service: 'folio' };
    const initial = 1 + seed;
    tracker.ingestObservation({ ...stream, kind: 'ready', timestamp: 0, pathKind: 'direct', businessBytesReceived: initial });
    const sample = { ...stream, kind: 'route_changed', pathKind: 'relay', timestamp: 1, businessBytesReceived: initial + 10 } as const;
    const close = { ...stream, kind: 'closed', timestamp: 1, businessBytesReceived: initial + 20 } as const;
    const ordered = seed & 1 ? [sample, close] : [close, sample];
    for (const [index, event] of ordered.entries()) tracker.ingestObservation({ ...event, timestamp: 1 + (seed & 2 ? index : 0) });
    const before = tracker.snapshot(new Map());
    expect(before.entries).toHaveLength(1);
    expect(before.entries[0]?.transport).toBe(seed & 1 ? 'relay' : 'direct');
    expect(before.entries[0]?.routes?.reduce((n, segment) => n + (segment.bytesReceived ?? 0), 0)).toBe(initial + 20);
    tracker.ingestObservation({ ...stream, timestamp: 3, kind: 'route_evaluated', decision: 'predicted', relayCount: 2 });
    tracker.ingestObservation({ ...close, timestamp: 4, businessBytesReceived: 0 });
    expect(tracker.snapshot(new Map())).toEqual(before);
  });
  it('YR10 marks only the fourth active switch within five minutes and the third real stalled cycle', () => {
    for (const at of [299_999, 300_000, 300_001]) {
      const tracker = new TrafficTracker({ selfDeviceId: 'local' });
      const stream = { streamId: 's', peerAlias: 'peer', service: 'folio' };
      tracker.ingestObservation({ ...stream, kind: 'ready', pathKind: 'direct', timestamp: 0 });
      for (const timestamp of [0, 1, 2, at]) {
        tracker.ingestObservation({ ...stream, timestamp, kind: 'route_changed', decision: 'switched', pathKind: 'relay', routeRef: `r${timestamp}` });
        const routes = tracker.snapshot(new Map()).entries[0]!.routes!;
        expect(Boolean(routes.at(-1)?.flapping)).toBe(timestamp === at && at < 300_000);
      }
      const work = { runRef: 'r', workRef: 'w', scopeClass: 'body', state: 'waiting', gaps: 1,
        waitReason: 'storage', sourceAvailable: true, appliedOps: 0, receivedBytes: 0 } as const;
      for (const cycle of [1, 2, 2, 3, 4]) {
        tracker.recordReplicaProgress({ ...work, cycle, elapsedMs: cycle * 1000, receivedBytes: cycle === 4 ? 9 : 0 });
        expect(Boolean(tracker.snapshot(new Map()).timeline?.at(-1)?.stalled)).toBe(cycle === 3);
      }
    }
  });
  it('YR10 a stalled replica observer cannot delay timeline delivery or revive a finished run', async () => {
    const tracker = new TrafficTracker({ selfDeviceId: 'local' });
    const diagnostics = new ReplicaDiagnostics();
    let resume!: () => void, delivered!: () => void, clock = 0;
    const slow = new Promise<void>(resolve => { resume = resolve; });
    const done = new Promise<void>(resolve => { delivered = resolve; });
    diagnostics.subscribe(() => slow);
    diagnostics.subscribe(event => {
      tracker.recordReplicaProgress(event);
      if (event.elapsedMs === 5) delivered();
    });
    const report = diagnostics.start('planner', () => clock)!;
    const work = { workRef: 'w', scopeClass: 'body', sourceDeviceId: 'source1', attemptRef: 'a' } as const;
    try {
      report({ phase: 'planning' });
      report({ ...work, phase: 'fetch', missingRanges: 2 });
      for (clock = 1; clock < 3; clock++) report({ ...work, phase: 'received', receivedBytes: clock * 10 });
      report({ ...work, phase: 'release', waitReason: 'source_lost' });
      report({ ...work, phase: 'fetch', attemptRef: 'b', sourceDeviceId: 'source2', reassignedBytes: 12 });
      clock = 4;
      report({ phase: 'complete' });
      report({ phase: 'complete' });
      clock = 5;
      report({ ...work, phase: 'received', receivedBytes: 999 });
      await done;
      const { timeline } = tracker.snapshot(new Map());
      expect(timeline?.map(step => step.state)).toEqual(['started', 'receiving', 'verifying', 'waiting', 'receiving', 'completed']);
      expect(timeline?.[2]?.receivedBytes).toBe(20);
      expect(timeline?.[4]).toMatchObject({ sourceChanged: true, reassignedBytes: 12 });
    } finally { resume(); diagnostics.close(); }
  });
  it('marks normal close reason="closed" as completed, preserves byte counts, and never marks real failures as completed', () => {
    let clock = 1_700_000_050_000;
    const tracker = new TrafficTracker({
      selfDeviceId: 'dev-local',
      maxEntries: 50,
      now: () => clock,
    });
    const deviceNames = new Map<string, string>([
      ['dev-local', 'Local Mac'],
      ['dev-desk', 'Studio Desktop'],
    ]);

    // 1) Pure Tandem SDK normal close (reason: 'closed')
    tracker.ingestObservation({
      streamId: 'stream-clean-1',
      kind: 'ready',
      timestamp: clock,
      service: 'folio',
      peerAlias: 'dev-desk',
      pathKind: 'local',
      handshakeMs: 4,
    });
    clock += 12;
    tracker.ingestObservation({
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

    // 2) Dual-emit order: adapter emits 'ok', then late SDK 'ready' (zeros) + SDK 'closed'
    clock += 10;
    tracker.ingestObservation({
      streamId: 'stream-dual-ok',
      kind: 'ready',
      timestamp: clock,
      service: 'folio',
      peerAlias: 'dev-desk',
      pathKind: 'direct_tcp',
      handshakeMs: 5,
    });
    clock += 8;
    tracker.ingestObservation({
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
    // Late SDK ready event with 0 counters must NOT zero out bytes or reopen stream
    clock += 20;
    tracker.ingestObservation({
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
    // Trailing SDK finishClose('closed')
    tracker.ingestObservation({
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

    // 3a) Real failure ('denied') followed by trailing Tandem stream.close() ('closed') MUST stay failed
    clock += 10;
    tracker.ingestObservation({
      streamId: 'stream-err-then-close',
      kind: 'ready',
      timestamp: clock,
      service: 'catalog',
      peerAlias: 'dev-desk',
      pathKind: 'direct_tcp',
    });
    clock += 15;
    tracker.ingestObservation({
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
    tracker.ingestObservation({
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

    // 3b) Revoked stream followed by trailing 'closed' MUST stay failed and keep unavailable service hint
    clock += 10;
    tracker.ingestObservation({
      streamId: 'stream-revoked-then-close',
      kind: 'ready',
      timestamp: clock,
      service: 'session',
      peerAlias: 'dev-desk',
      pathKind: 'relay',
    });
    clock += 5;
    tracker.ingestObservation({
      streamId: 'stream-revoked-then-close',
      kind: 'revoked',
      timestamp: clock,
      service: 'session',
      peerAlias: 'dev-desk',
      pathKind: 'relay',
      reason: 'device_revoked',
    });
    clock += 20;
    tracker.ingestObservation({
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
    tracker.ingestObservation({
      streamId: 'stream-close-then-err',
      kind: 'ready',
      timestamp: clock,
      service: 'provider',
      peerAlias: 'dev-desk',
      pathKind: 'direct_tcp',
    });
    clock += 10;
    tracker.ingestObservation({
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
    tracker.ingestObservation({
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

    // 5) Real abnormal close reasons must ALWAYS remain failed
    const abnormalReasons = [
      'cancelled',
      'delivery_unknown',
      'protocol_error',
      'relay_transit_disabled',
      'policy_tightened',
      'transportFailedBeforeDispatch',
      'stale_offer',
      'connection_reset',
      'revoked',
      'network_closed',
    ];
    for (const reason of abnormalReasons) {
      clock += 5;
      tracker.ingestObservation({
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

    // 6) Failed dial closing with reason: 'closed' must STILL be marked failed
    clock += 5;
    tracker.ingestObservation({
      streamId: 'dial:inst-closed:offer-9',
      kind: 'selected',
      timestamp: clock,
      service: 'workspace',
      peerAlias: 'dev-offline',
      pathKind: 'direct_tcp',
    });
    clock += 5;
    tracker.ingestObservation({
      streamId: 'dial:inst-closed:offer-9',
      kind: 'closed',
      timestamp: clock,
      service: 'workspace',
      peerAlias: 'dev-offline',
      pathKind: 'direct_tcp',
      reason: 'closed',
    });

    const snap = tracker.snapshot(deviceNames, 100);
    const byId = new Map(snap.entries.map((e) => [e.callId, e]));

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

    expect(snap.summary).toEqual({
      activeStreams: 0,
      bytesSent: 137 + 540 + 96 + 40 + 200 + abnormalReasons.length * 10,
      bytesReceived: 16_160 + 1040 + 32 + 10 + 50 + abnormalReasons.length * 5,
      retransmits: 1,
    });

    expect(tracker.getServiceHint('folio', 'dev-desk')?.health).toBe('healthy');
    expect(tracker.getServiceHint('catalog', 'dev-desk')?.health).toBe('degraded');
    expect(tracker.getServiceHint('session', 'dev-desk')?.health).toBe('unavailable');
    expect(tracker.getServiceHint('workspace', 'dev-offline')?.health).toBe('degraded');
  });

  const TANDEM_SDK_PATH = process.env.YURI_TANDEM_SDK_PATH ?? '';
  const TANDEM_LIB_PATH = process.env.YURI_TANDEM_NATIVE_LIB ?? process.env.TANDEM_SDK_LIB_PATH ?? '';
  const HAS_REAL_TANDEM = existsSync(TANDEM_SDK_PATH) && existsSync(TANDEM_LIB_PATH);

  it.skipIf(!HAS_REAL_TANDEM)(
    'records real Tandem normal stream closes as completed and real denied/failing streams as failed after SDK observe drain',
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

      const directoryServer = await sdkMod.TandemDirectoryServer.start({ allowSelfRegistration: true,
        host: '127.0.0.1',
        port: 0,
        nativeLibPath: TANDEM_LIB_PATH,
      });
      const dirA = await makeTempDir();
      const dirB = await makeTempDir();

      const svcA = createNetworkService({
        dataDir: path.join(dirA, 'net'),
        appId: 'yuri',
        deviceName: 'Traffic-Node-A',
        sdkModulePath: TANDEM_SDK_PATH,
        nativeLibraryPath: TANDEM_LIB_PATH,
        profile: {
          directoryUrl: directoryServer.directoryUrl,
          relayUrl: directoryServer.relayUrl,
          issuerId: directoryServer.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: ['catalog', 'provider'] },
      });

      const svcB = createNetworkService({
        dataDir: path.join(dirB, 'net'),
        appId: 'yuri',
        deviceName: 'Traffic-Node-B',
        sdkModulePath: TANDEM_SDK_PATH,
        nativeLibraryPath: TANDEM_LIB_PATH,
        profile: {
          directoryUrl: directoryServer.directoryUrl,
          relayUrl: directoryServer.relayUrl,
          issuerId: directoryServer.issuerId,
          enableDirectListen: true,
        },
        policy: { preloadServices: ['catalog', 'provider'] },
      });

      try {
        const regA = await svcA.account.register({ accountId: 'traffic-e2e-acct', displayName: 'Traffic-Node-A' });
        const signInB = await svcB.account.signIn({
          accountId: 'traffic-e2e-acct',
          networkId: regA.networkId,
          displayName: 'Traffic-Node-B',
        });
        await svcA.account.approve({
          joinRequestId: signInB.joinRequest!.requestId,
          expectedEpoch: regA.membershipEpoch,
        });
        const claimB = await svcB.account.claimDecision({ joinRequestId: signInB.joinRequest!.requestId });
        expect(claimB.state).toBe('active');

        const netA = svcA.requireNetwork();
        const netB = svcB.requireNetwork();

        const trackerA = new TrafficTracker({ selfDeviceId: netA.self.deviceId });
        const unsubA = svcA.observe((ev) => trackerA.ingestObservation(ev));

        // Node B publishes 'catalog' (succeeds) and 'provider' (throws inside handler -> real protocol/stream failure)
        const unpubCatalog = netB.publish('catalog', {}, async () => new Response(JSON.stringify({ ok: true, data: 'hello-tandem' }), { status: 200 }));
        const unpubProvider = netB.publish('provider', {}, async () => {
          throw new Error('simulated_provider_crash');
        });

        try {
          await netB.flushPublications();
          await netA.syncService('catalog');
          await netA.syncService('provider');

          const catalogOffers = netA.list('catalog').filter((o) => o.deviceId === netB.self.deviceId);
          expect(catalogOffers.length).toBeGreaterThan(0);

          // 1) Normal RPC over real Tandem stream
          const before = netA.trafficSample!();
          const okRes = await netA.request(catalogOffers, new Request('http://swarm.local/ping'));
          expect(okRes.status).toBe(200);
          expect(await okRes.json()).toEqual({ ok: true, data: 'hello-tandem' });
          const after = netA.trafficSample!();
          expect(after.epoch).toBe(before.epoch);
          expect(after.sent).toBeGreaterThan(before.sent);
          expect(after.received).toBeGreaterThan(before.received);

          // Wait for Tandem SDK observe() loop (20ms poll) to drain real finishClose('closed')
          const okDeadline = Date.now() + 1000;
          while (Date.now() < okDeadline) {
            if (svcA.getObservations().some((e) => e.service === 'catalog' && e.kind === 'closed' && e.reason === 'closed')) {
              break;
            }
            await new Promise((r) => setTimeout(r, 25));
          }
          expect(
            svcA.getObservations().some((e) => e.service === 'catalog' && e.kind === 'closed' && e.reason === 'closed'),
          ).toBe(true);

          // 2) Real failure over real Tandem stream (remote handler throws -> ERR frame + trailing stream.close('closed'))
          const providerOffers = netA.list('provider').filter((o) => o.deviceId === netB.self.deviceId);
          expect(providerOffers.length).toBeGreaterThan(0);
          await expect(netA.request(providerOffers, new Request('http://swarm.local/boom'))).rejects.toThrow();

          const failDeadline = Date.now() + 1000;
          while (Date.now() < failDeadline) {
            if (svcA.getObservations().some((e) => e.service === 'provider' && e.kind === 'closed' && e.reason === 'closed')) {
              break;
            }
            await new Promise((r) => setTimeout(r, 25));
          }
          expect(
            svcA.getObservations().some((e) => e.service === 'provider' && e.kind === 'closed' && e.reason === 'closed'),
          ).toBe(true);

          const snap = trackerA.snapshot(new Map([[netA.self.deviceId, 'Traffic-Node-A'], [netB.self.deviceId, 'Traffic-Node-B']]));
          const catalogEntries = snap.entries.filter((e) => e.operation === 'catalog.stream');
          const providerEntries = snap.entries.filter((e) => e.operation === 'provider.stream');

          expect(catalogEntries.length).toBeGreaterThan(0);
          expect(catalogEntries.every((e) => e.status === 'completed' && e.reason !== 'closed')).toBe(true);
          expect(catalogEntries.some((e) => (e.bytesSent ?? 0) > 0 && (e.bytesReceived ?? 0) > 0)).toBe(true);
          expect(catalogEntries.some((e) => Number(e.detail?.transferMs) > 0)).toBe(true);
          expect(trackerA.getServiceHint('catalog', netB.self.deviceId)?.health).toBe('healthy');

          expect(providerEntries.length).toBeGreaterThan(0);
          expect(providerEntries.every((e) => e.status === 'failed' && e.reason !== 'closed')).toBe(true);
          expect(providerEntries.some((e) => (e.bytesSent ?? 0) > 0)).toBe(true);

          expect(snap.summary.activeStreams).toBe(0);
          expect(snap.summary.bytesSent).toBeGreaterThan(0);
          expect(snap.summary.bytesReceived).toBeGreaterThan(0);
        } finally {
          unsubA();
          unpubCatalog();
          unpubProvider();
        }
      } finally {
        await svcA.close();
        await svcB.close();
        await directoryServer.close();
      }
    },
    20_000,
  );
});
