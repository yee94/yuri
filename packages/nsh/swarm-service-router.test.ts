import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSwarmServiceRouter, type SwarmRouterTransport, type SwarmStorageAdapter } from './swarm-service-router';
import {
  SwarmError,
  type SwarmCatalogPageResponse,
  type SwarmCatalogSessionRow,
  type SwarmIdentity,
  type SwarmNetworkEnvironment,
  type SwarmRoute,
} from './swarm-types';

function createMemoryStorage(): SwarmStorageAdapter {
  const data = new Map<string, string>();
  return {
    async getItem(key) { return data.get(key) ?? null; },
    async setItem(key, value) { data.set(key, value); },
    async removeItem(key) { data.delete(key); },
    keys() { return [...data.keys()]; },
  };
}

const selfA: SwarmIdentity = {
  issuerId: 'issuer-1',
  accountId: 'acct-a',
  networkId: 'net-a',
  appId: 'yuri',
  deviceId: 'mobile-m',
  instanceId: 'mobile-m-inst',
};

const selfB: SwarmIdentity = {
  ...selfA,
  accountId: 'acct-b',
  networkId: 'net-b',
};

const makeSessionRow = (sid: string, title: string, anchor: string, deviceName: string): SwarmCatalogSessionRow => ({
  sid,
  spaceId: 'space-a',
  projectId: 'proj-1',
  locationId: 'loc-b',
  title,
  sourceDeviceName: deviceName,
  writer: { deviceId: 'dev-b', gatewayId: 'gw-b', runtimeId: 'default', epoch: 3 },
  contentRevision: 5,
  activityUpdatedAt: 1_700_000_000_000,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  archivedAt: 0,
  readWatermark: 4,
  manualUnread: false,
  hasReplica: false,
  replicaRefs: [],
  partitionScope: 'catalog/main',
  anchor,
});

describe('swarm-service-router (Y3 / S04 / S05 / S16 / S18)', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  it('S04: preserves page when node A sleeps and node C has incomparable vector {a:7,b:6} vs {a:8,b:4}, switches once C reaches {a:8,b:6}, and keeps session B stream uninterrupted', async () => {
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();
    let nodeAOnline = true;
    let nodeCFailing = false;
    let nodeCCoverage = { 'catalog/main': { a: 7, b: 6 } };
    let sessionStreamClosedCount = 0;
    let sessionEmit: ((frame: { type: string; data: Record<string, unknown> }) => void) | undefined;

    const routesFor = (service: string): SwarmRoute[] => {
      if (service === 'catalog') {
        const list: SwarmRoute[] = [];
        if (nodeAOnline) {
          list.push({
            offer: {
              id: 'cat-a', service: 'catalog', instanceId: 'inst-a', deviceId: 'dev-a',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page', 'watch'],
              metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 8, b: 4 } } },
            },
            path: 'lan', rttMs: 5, observedAt: now, expiresAt: now + 60_000,
          });
        }
        list.push({
          offer: {
            id: 'cat-c', service: 'catalog', instanceId: 'inst-c', deviceId: 'dev-c',
            revision: 'r2', expiresAt: now + 60_000, major: 1, features: ['page', 'watch'],
            metadata: { mirrorReady: true, coverage: nodeCCoverage },
          },
          path: 'lan', rttMs: 8, observedAt: now, expiresAt: now + 60_000,
        });
        return list;
      }
      if (service === 'session') {
        return [{
          offer: { id: 'sess-b', service: 'session', instanceId: 'other', deviceId: 'other', revision: 's0', expiresAt: now + 60_000, metadata: {} },
          path: 'local', observedAt: now, expiresAt: now + 60_000,
        }, {
          offer: {
            id: 'sess-b', service: 'session', instanceId: 'inst-b', deviceId: 'dev-b',
            revision: 's1', expiresAt: now + 60_000, major: 1, features: ['open', 'watch', 'command', 'receipt'],
            metadata: {},
          },
          path: 'lan', rttMs: 4, observedAt: now, expiresAt: now + 60_000,
        }];
      }
      return [];
    };

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => selfA,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: service => routesFor(service),
      async request(route, req) {
        if (route.offer.service === 'catalog' && req.path === '/page') {
          if (route.offer.instanceId === 'inst-a') {
            if (!nodeAOnline) throw new SwarmError('transportFailedBeforeDispatch', 'node A sleeping');
            const body: SwarmCatalogPageResponse<SwarmCatalogSessionRow> = {
              requestId: 'req-a1', servingInstance: 'inst-a', revision: 'rev-a1',
              coverage: { 'catalog/main': { a: 8, b: 4 } }, complete: true, missingScopes: [],
              data: {
                items: [makeSessionRow('sid-1', 'Order Service (A)', 'anchor-1', 'Dev B')],
                nextAnchor: 'anchor-1',
              },
            };
            return { status: 200, headers: {}, body };
          }
          if (route.offer.instanceId === 'inst-c') {
            if (nodeCFailing) throw new SwarmError('transportFailedBeforeDispatch', 'unreachable');
            const body: SwarmCatalogPageResponse<SwarmCatalogSessionRow> = {
              requestId: 'req-c1', servingInstance: 'inst-c', revision: 'rev-c2',
              coverage: nodeCCoverage, complete: true, missingScopes: [],
              data: {
                items: [
                  makeSessionRow('sid-1', 'Order Service (C synced)', 'anchor-1', 'Dev B'),
                  makeSessionRow('sid-2', 'Billing Service', 'anchor-2', 'Dev B'),
                ],
                nextAnchor: 'anchor-2',
              },
            };
            return { status: 200, headers: {}, body };
          }
        }
        throw new SwarmError('unavailable', 'unexpected route');
      },
      openStream(route, _req, callbacks) {
        expect(route.offer.instanceId).toBe('inst-b');
        sessionEmit = callbacks.onEvent;
        callbacks.onReady(route);
        return {
          close() { sessionStreamClosedCount += 1; },
        };
      },
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const onWholeWindowSwitch = vi.fn();
    const router = createSwarmServiceRouter({ transport, storage });

    // 1. Initial catalog read from A -> seen vector becomes {a:8, b:4}
    const page1 = await router.queryCatalogPage({ collection: 'sessions', limit: 20 });
    expect(page1.servedBy).toBe('inst-a');
    expect(page1.items.map(i => i.sid)).toEqual(['sid-1']);
    expect(router.state().seenCoverage).toEqual({ 'catalog/main': { a: 8, b: 4 } });

    // 2. Open session B live stream (independent of catalog node A)
    const receivedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
    const sessionHandle = router.openSessionStream(
      { sid: 'sid-1', targetInstanceId: 'inst-b', targetDeviceId: 'dev-b', writerEpoch: 3, afterEvent: 10 },
      { onEvent: frame => receivedEvents.push(frame) },
    );
    expect(sessionHandle.state()).toBe('live');

    // 3. Node A goes to sleep; C only has {a:7, b:6} (incomparable to {a:8, b:4})
    nodeAOnline = false;
    const switchBlocked = await router.switchCatalogNode({ collection: 'sessions' });
    expect(switchBlocked.switched).toBe(false);
    expect(switchBlocked.preserved).toBe(true);
    expect(switchBlocked.reason).toBe('incomparable_coverage');
    expect(switchBlocked.gaps).toEqual([{ scope: 'catalog/main', actor: 'a', from: 8, through: 8 }]);
    // Cached items from A are preserved, no regression
    expect(router.getCachedPage('sessions').items.map(i => i.title)).toEqual(['Order Service (A)']);
    // Session B stream stays completely alive and still delivers events
    sessionEmit?.({ type: 'delta', data: { seq: 11, text: 'streaming while A sleeps' } });
    expect(sessionStreamClosedCount).toBe(0);
    expect(receivedEvents).toHaveLength(1);
    expect(onWholeWindowSwitch).not.toHaveBeenCalled();

    // 4. Node C catches up to {a:8, b:6}; switch succeeds cleanly without touching session B
    nodeCCoverage = { 'catalog/main': { a: 8, b: 6 } };
    nodeAOnline = true;
    nodeCFailing = true;
    expect(await router.switchCatalogNode()).toMatchObject({ switched: false, preserved: true, servingInstance: 'inst-a' });
    expect(router.state()).toMatchObject({ connected: true, offline: false });
    nodeCFailing = false;
    const switchOk = await router.switchCatalogNode({ collection: 'sessions' });
    nodeAOnline = false;
    expect(switchOk.switched).toBe(true);
    expect(switchOk.servingInstance).toBe('inst-c');
    expect(router.state().seenCoverage).toEqual({ 'catalog/main': { a: 8, b: 6 } });
    expect(await router.switchCatalogNode({ collection: 'sessions' })).toMatchObject({ switched: false, preserved: true, servingInstance: 'inst-c' });
    expect(router.state().connected).toBe(true);
    expect(router.getCachedPage('sessions').items.map(i => i.sid)).toEqual(['sid-1', 'sid-2']);

    // Session B stream was never closed or restarted
    sessionEmit?.({ type: 'delta', data: { seq: 12, text: 'still streaming after catalog switch' } });
    expect(sessionStreamClosedCount).toBe(0);
    expect(receivedEvents).toHaveLength(2);
    const retired = sessionEmit;
    router.onBackground();
    expect((await router.onForeground()).resumedStreams).toBe(1);
    retired?.({ type: 'delta', data: { seq: 100 } });
    sessionEmit?.({ type: 'delta', data: { seq: 101, writerEpoch: 1 } });
    expect(sessionHandle.lastEventSeq()).toBe(12);
    expect(receivedEvents).toHaveLength(2);
    sessionHandle.close();
    expect(sessionStreamClosedCount).toBe(2);
  });

  it('uses stable afterAnchor pagination across catalog node switches and never passes private DB cursors', async () => {
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();
    const seenRequests: Array<{ instanceId: string; body: Record<string, unknown> }> = [];
    let useNodeB = false;

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => selfA,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: () => [
        {
          offer: {
            id: useNodeB ? 'cat-b' : 'cat-a',
            service: 'catalog',
            instanceId: useNodeB ? 'inst-b' : 'inst-a',
            deviceId: useNodeB ? 'dev-b' : 'dev-a',
            revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
            metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 5 } } },
          },
          path: 'lan', observedAt: now, expiresAt: now + 60_000,
        },
      ],
      async request(route, req) {
        const body = (req.body ?? {}) as Record<string, unknown>;
        seenRequests.push({ instanceId: route.offer.instanceId, body });
        if (!body.afterAnchor) {
          return {
            status: 200, headers: {},
            body: {
              requestId: 'p1', servingInstance: route.offer.instanceId, revision: 'rev-1',
              coverage: { 'catalog/main': { a: 5 } }, complete: true, missingScopes: [],
              data: { items: [makeSessionRow('sid-1', 'First', 'ts:200|sid-1', 'Mac A')], nextAnchor: 'ts:200|sid-1' },
            },
          };
        }
        return {
          status: 200, headers: {},
          body: {
            requestId: 'p2', servingInstance: route.offer.instanceId, revision: 'rev-2',
            coverage: { 'catalog/main': { a: 5 } }, complete: true, missingScopes: [],
            data: { items: [makeSessionRow('sid-2', 'Second', 'ts:100|sid-2', 'Mac A')] },
          },
        };
      },
      openStream: () => ({ close() {} }),
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage });
    const first = await router.queryCatalogPage({ collection: 'sessions', limit: 1 });
    expect(first.nextAnchor).toBe('ts:200|sid-1');

    // Switch catalog provider to inst-b and continue paging with stable afterAnchor
    useNodeB = true;
    const second = await router.queryCatalogPage({ collection: 'sessions', afterAnchor: first.nextAnchor, limit: 1 });
    expect(second.servedBy).toBe('inst-b');
    expect(second.items.map(i => i.sid)).toEqual(['sid-2']);
    expect(seenRequests[1]?.instanceId).toBe('inst-b');
    expect(seenRequests[1]?.body.afterAnchor).toBe('ts:200|sid-1');
    expect(seenRequests[1]?.body.cursor).toBeUndefined();
  });

  it('S05: persists command target before dispatch, does not resubmit on delivery_unknown or catalog switch, and reconciles via original instance session.receipt', async () => {
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();
    let commandAttempts = 0;
    const receiptQueries: Array<{ instanceId: string; commandId: string }> = [];

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => selfA,
      networkEnvironment: () => ({
        online: true, transportType: 'cellular', lanAllowed: false, relayAllowed: true,
        offlineDirectAllowed: false, externalVpnActive: true,
      }),
      listRoutes: service => service === 'session'
        ? [{
            offer: {
              id: 'sess-b', service: 'session', instanceId: 'inst-b', deviceId: 'dev-b',
              revision: 's1', expiresAt: now + 60_000, major: 1, features: ['command', 'receipt'],
              metadata: {},
            },
            path: 'relay', observedAt: now, expiresAt: now + 60_000,
          }]
        : [],
      async request(route, req) {
        if (req.path === '/command') {
          commandAttempts += 1;
          // Connection drops after first business byte written
          throw new SwarmError('delivery_unknown', 'stream broke after write');
        }
        if (req.path === '/receipt') {
          const payload = req.body as { sid: string; commandId: string };
          receiptQueries.push({ instanceId: route.offer.instanceId, commandId: payload.commandId });
          return {
            status: 200, headers: {},
            body: {
              requestId: 'rcpt-1', servingInstance: 'inst-b',
              data: { status: 'completed', receipt: { nativeInputId: 'native-42' } },
            },
          };
        }
        throw new SwarmError('unavailable');
      },
      openStream: () => ({ close() {} }),
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage });
    const outcome = await router.submitSessionCommand({
      sid: 'sid-1',
      commandId: 'cmd-100',
      targetInstanceId: 'inst-b',
      targetDeviceId: 'dev-b',
      writerEpoch: 3,
      kind: 'prompt',
      body: { text: 'Deploy staging' },
    });

    expect(outcome.status).toBe('unknown');
    expect(commandAttempts).toBe(1);

    // Persisted pending receipt survives restart and resolves only against original target inst-b
    const restarted = createSwarmServiceRouter({ transport, storage });
    await restarted.hydrate();
    expect(restarted.pendingCommands()).toHaveLength(1);
    expect(restarted.pendingCommands()[0]).toMatchObject({
      commandId: 'cmd-100',
      targetInstanceId: 'inst-b',
      status: 'unknown',
    });

    const reconciled = await restarted.reconcilePendingCommands();
    expect(reconciled).toEqual([{ commandId: 'cmd-100', status: 'completed', targetInstanceId: 'inst-b' }]);
    expect(receiptQueries).toEqual([{ instanceId: 'inst-b', commandId: 'cmd-100' }]);
    expect(commandAttempts).toBe(1); // Never re-dispatched!
    expect(restarted.pendingCommands()).toHaveLength(0);
  });

  it('S16 & S18: reports true offline cache with missingScopes when all nodes offline, isolates accounts on signOut/revoke, and verifies authority on foreground resume', async () => {
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();
    let currentSelf: SwarmIdentity | null = selfA;
    let onlineRoutes = true;
    let revokedOnResume = false;
    let streamClosedOnBg = 0;

    const env: SwarmNetworkEnvironment = {
      online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
      offlineDirectAllowed: true, externalVpnActive: true,
    };

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => currentSelf,
      networkEnvironment: () => env,
      listRoutes: service => {
        if (!onlineRoutes) return [];
        if (service === 'catalog') {
          return [{
            offer: {
              id: 'cat-a', service: 'catalog', instanceId: 'inst-a', deviceId: 'dev-a',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
              metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 3 } } },
            },
            path: 'relay', observedAt: now, expiresAt: now + 60_000,
          }];
        }
        return [{
          offer: {
            id: 'sess-b', service: 'session', instanceId: 'inst-b', deviceId: 'dev-b',
            revision: 's1', expiresAt: now + 60_000, major: 1, features: ['watch'],
            metadata: {},
          },
          path: 'relay', observedAt: now, expiresAt: now + 60_000,
        }];
      },
      async request(route) {
        return {
          status: 200, headers: {},
          body: {
            requestId: 'r1', servingInstance: route.offer.instanceId, revision: 'rev-1',
            coverage: { 'catalog/main': { a: 3 } }, complete: true, missingScopes: [],
            data: { items: [makeSessionRow('sid-a', 'Account A Secret Session', 'a1', 'Dev A')] },
          },
        };
      },
      openStream: (_route, _req, callbacks) => {
        callbacks.onReady(_route);
        return { close() { streamClosedOnBg += 1; } };
      },
      async verifyAuthority() {
        return revokedOnResume ? { valid: false, reason: 'revoked' } : { valid: true, membershipEpoch: 2 };
      },
    };

    const router = createSwarmServiceRouter({ transport, storage });
    await router.queryCatalogPage({ collection: 'sessions' });
    const stream = router.openSessionStream(
      { sid: 'sid-a', targetInstanceId: 'inst-b', targetDeviceId: 'dev-b', writerEpoch: 3, afterEvent: 0 },
      { onEvent: () => {} },
    );
    expect(stream.state()).toBe('live');

    // All nodes go offline -> returns verified cache with explicit offline & missingScopes, NEVER fake connected
    onlineRoutes = false;
    const offlinePage = await router.queryCatalogPage({ collection: 'sessions' });
    expect(offlinePage.fromCache).toBe(true);
    expect(offlinePage.offline).toBe(true);
    expect(offlinePage.missingScopes).toEqual(['catalog/main']);
    expect(router.state().connected).toBe(false);
    expect(offlinePage.items.map(i => i.sid)).toEqual(['sid-a']);

    // Background suspends active streams
    router.onBackground();
    expect(streamClosedOnBg).toBe(1);

    // Foreground resume detects revocation -> wipes account A cache and refuses cross-account leak
    revokedOnResume = true;
    const resumeResult = await router.onForeground();
    expect(resumeResult.authorized).toBe(false);
    expect(resumeResult.reason).toBe('revoked');
    expect(router.getCachedPage('sessions').items).toEqual([]);

    // Switch to account B -> never sees account A cache
    currentSelf = selfB;
    await router.hydrate();
    expect(router.getCachedPage('sessions').items).toEqual([]);
  });

  it('isolates catalog cache, pending commands, streams, and revocation across different issuers with identical accountId/networkId/sid/writer and different device/instance identities', async () => {
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();
    const selfIssuer1: SwarmIdentity = { ...selfA, issuerId: 'issuer-alpha' };
    const selfIssuer2SameAcct: SwarmIdentity = { ...selfA, issuerId: 'issuer-beta' };
    const selfIssuer1NewDevice: SwarmIdentity = { ...selfIssuer1, deviceId: 'mobile-new', instanceId: 'mobile-new-inst' };
    let currentSelf: SwarmIdentity | null = selfIssuer1;
    let streamClosedCount = 0;

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => currentSelf,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: service => {
        if (service === 'catalog') {
          return [{
            offer: {
              id: 'cat-1', service: 'catalog', instanceId: 'inst-a', deviceId: 'dev-a',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
              metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 5 } } },
            },
            path: 'lan', observedAt: now, expiresAt: now + 60_000,
          }];
        }
        return [{
          offer: {
            id: 'sess-b', service: 'session', instanceId: 'inst-b', deviceId: 'dev-b',
            revision: 's1', expiresAt: now + 60_000, major: 1, features: ['open', 'watch', 'command', 'receipt'],
            metadata: {},
          },
          path: 'lan', observedAt: now, expiresAt: now + 60_000,
        }];
      },
      async request(route, req) {
        if (route.offer.service === 'catalog') {
          const tag = currentSelf?.issuerId ?? 'none';
          return {
            status: 200, headers: {},
            body: {
              requestId: `req-${tag}`, servingInstance: 'inst-a', revision: 'rev-1',
              coverage: { 'catalog/main': { a: 5 } }, complete: true, missingScopes: [],
              data: { items: [makeSessionRow('sid-same', `Session for ${tag}`, 'a1', 'Dev B')] },
            },
          };
        }
        if (req.path === '/command') {
          throw new SwarmError('delivery_unknown', 'timeout');
        }
        throw new SwarmError('unavailable', 'unexpected');
      },
      openStream: (route, _req, callbacks) => {
        callbacks.onReady(route);
        return { close() { streamClosedCount += 1; } };
      },
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage });
    // Populate issuer-alpha catalog + pending command + live stream
    await router.queryCatalogPage({ collection: 'sessions' });
    await router.submitSessionCommand({
      sid: 'sid-same',
      commandId: 'cmd-same-1',
      targetInstanceId: 'inst-b',
      targetDeviceId: 'dev-b',
      kind: 'prompt',
      body: { text: 'alpha prompt' },
    });
    const stream1 = router.openSessionStream(
      { sid: 'sid-same', targetInstanceId: 'inst-b', targetDeviceId: 'dev-b', writerEpoch: 3, afterEvent: 0 },
      { onEvent: () => {} },
    );
    expect(stream1.state()).toBe('live');
    expect(router.getCachedPage('sessions').items[0]?.title).toBe('Session for issuer-alpha');
    expect(router.pendingCommands()).toHaveLength(1);

    // Switch synchronously to issuer-beta (same accountId/networkId/deviceId/instanceId/sid/writer):
    // Synchronous getters MUST immediately refuse leaking issuer-alpha cache or pending commands BEFORE hydrate()!
    currentSelf = selfIssuer2SameAcct;
    expect(router.getCachedPage('sessions').items).toEqual([]);
    expect(router.pendingCommands()).toEqual([]);

    // Hydrating issuer-beta must close issuer-alpha stream and load separate cache
    await router.hydrate();
    expect(streamClosedCount).toBe(1);
    expect(router.getCachedPage('sessions').items).toEqual([]);
    await router.queryCatalogPage({ collection: 'sessions' });
    expect(router.getCachedPage('sessions').items[0]?.title).toBe('Session for issuer-beta');

    // Retiring issuer-alpha by full identity MUST NOT wipe issuer-beta's persisted storage!
    await router.retireIdentity(selfIssuer1);
    expect(router.getCachedPage('sessions').items[0]?.title).toBe('Session for issuer-beta');

    // Restarting router as issuer-beta still restores issuer-beta cache
    const restartedBeta = createSwarmServiceRouter({ transport, storage });
    await restartedBeta.hydrate();
    expect(restartedBeta.getCachedPage('sessions').items[0]?.title).toBe('Session for issuer-beta');

    // Switching to same issuer-alpha + same accountId/networkId but a DIFFERENT device/instance identity MUST NOT see issuer-alpha old device cache
    currentSelf = selfIssuer1NewDevice;
    await restartedBeta.hydrate();
    expect(restartedBeta.getCachedPage('sessions').items).toEqual([]);
    expect('retireAccount' in restartedBeta).toBe(false);
  });

  it('async retireIdentity does NOT clear a newly switched identity that activates while storage removal is in flight', async () => {
    const now = 1_700_000_000_000;
    const rawStore = new Map<string, string>();
    let releaseRemove!: () => void;
    let removeStarted!: () => void;
    const removeStartedPromise = new Promise<void>(resolve => { removeStarted = resolve; });
    const removeGate = new Promise<void>(resolve => { releaseRemove = resolve; });
    const storage: SwarmStorageAdapter = {
      async getItem(key) { return rawStore.get(key) ?? null; },
      async setItem(key, value) { rawStore.set(key, value); },
      async removeItem(key) {
        removeStarted();
        await removeGate;
        rawStore.delete(key);
      },
      keys() { return [...rawStore.keys()]; },
    };

    const selfIssuer1: SwarmIdentity = { ...selfA, issuerId: 'issuer-old' };
    const selfIssuer2: SwarmIdentity = { ...selfA, issuerId: 'issuer-new' };
    let currentSelf: SwarmIdentity | null = selfIssuer1;

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => currentSelf,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: service => {
        if (service === 'catalog') {
          return [{
            offer: {
              id: 'cat-1', service: 'catalog', instanceId: 'inst-a', deviceId: 'dev-a',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
              metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 5 } } },
            },
            path: 'lan', observedAt: now, expiresAt: now + 60_000,
          }];
        }
        return [{
          offer: {
            id: 'sess-b', service: 'session', instanceId: 'inst-b', deviceId: 'dev-b',
            revision: 's1', expiresAt: now + 60_000, major: 1, features: ['watch'],
            metadata: {},
          },
          path: 'lan', observedAt: now, expiresAt: now + 60_000,
        }];
      },
      async request() {
        const tag = currentSelf?.issuerId ?? 'none';
        return {
          status: 200, headers: {},
          body: {
            requestId: `req-${tag}`, servingInstance: 'inst-a', revision: 'rev-1',
            coverage: { 'catalog/main': { a: 5 } }, complete: true, missingScopes: [],
            data: { items: [makeSessionRow('sid-race', `Title ${tag}`, 'a1', 'Dev B')] },
          },
        };
      },
      openStream: (route, _req, callbacks) => {
        callbacks.onReady(route);
        return { close() {} };
      },
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage });
    await router.queryCatalogPage({ collection: 'sessions' });
    expect(router.getCachedPage('sessions').items[0]?.title).toBe('Title issuer-old');

    // Start retiring old identity (pauses on async storage.removeItem)
    const retiring = router.retireIdentity(selfIssuer1);
    await removeStartedPromise;

    // Meanwhile, user signs into new identity (different issuer, SAME accountId/networkId) and queries catalog + opens stream
    currentSelf = selfIssuer2;
    await router.queryCatalogPage({ collection: 'sessions' });
    const liveStreamB = router.openSessionStream(
      { sid: 'sid-race', targetInstanceId: 'inst-b', targetDeviceId: 'dev-b', writerEpoch: 3, afterEvent: 0 },
      { onEvent: () => {} },
    );
    expect(router.getCachedPage('sessions').items[0]?.title).toBe('Title issuer-new');
    expect(liveStreamB.state()).toBe('live');

    // Release old identity's delayed storage removal -> MUST NOT clear issuer-new's in-memory cache or stream!
    releaseRemove();
    await retiring;
    expect(router.getCachedPage('sessions').items[0]?.title).toBe('Title issuer-new');
    expect(liveStreamB.state()).toBe('live');
  });

  it('real HTTP integration: talks to live catalog & session servers over in-app HTTP without VPN', async () => {
    const readBody = (req: IncomingMessage) => new Promise<string>(resolve => {
      let buf = '';
      req.on('data', chunk => { buf += chunk; });
      req.on('end', () => resolve(buf));
    });

    const serverA = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const raw = await readBody(req);
      const parsed = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        requestId: 'http-a1',
        servingInstance: 'inst-http-a',
        revision: 'rev-http-1',
        coverage: { 'catalog/main': { a: 10 } },
        complete: true,
        missingScopes: [],
        data: {
          items: [makeSessionRow('sid-live', `Live ${parsed.collection ?? 'sessions'}`, 'anchor-live', 'Live Mac')],
          nextAnchor: 'anchor-live',
        },
      }));
    });
    servers.push(serverA);
    await new Promise<void>(resolve => serverA.listen(0, '127.0.0.1', resolve));
    const portA = (serverA.address() as { port: number }).port;

    const now = Date.now();
    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => selfA,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: () => [{
        offer: {
          id: 'live-a', service: 'catalog', instanceId: 'inst-http-a', deviceId: 'dev-a',
          revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
          metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 10 } } },
        },
        path: 'lan',
        endpoint: `http://127.0.0.1:${portA}`,
        observedAt: now,
        expiresAt: now + 60_000,
      }],
      async request(route, req) {
        const response = await fetch(`${route.endpoint}${req.path}`, {
          method: req.method,
          headers: { 'content-type': 'application/json' },
          body: req.body ? JSON.stringify(req.body) : undefined,
        });
        return {
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
          body: await response.json(),
        };
      },
      openStream: () => ({ close() {} }),
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage: createMemoryStorage() });
    const page = await router.queryCatalogPage({ collection: 'sessions', limit: 10 });
    expect(page.fromCache).toBe(false);
    expect(page.servedBy).toBe('inst-http-a');
    expect(page.items[0]?.title).toBe('Live sessions');
  });

  it('normalizes YC catalog InstanceRef servingInstance objects into canonical instance IDs', async () => {
    const now = Date.now();
    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => selfA,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: () => [{
        offer: {
          id: 'yc-cat-1', service: 'catalog', instanceId: 'gw-alpha', deviceId: 'dev-alpha',
          revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
          metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 4 } } },
        },
        path: 'lan', observedAt: now, expiresAt: now + 60_000,
      }],
      async request() {
        return {
          status: 200,
          headers: {},
          body: {
            requestId: 'yc-1',
            servingInstance: { deviceId: 'dev-alpha', gatewayId: 'gw-alpha', runtimeId: 'default' },
            revision: 'rev-yc-1',
            coverage: { 'catalog/main': { a: 4 } },
            complete: true,
            missingScopes: [],
            data: { items: [makeSessionRow('sid-yc', 'From YC Catalog', 'a-yc', 'Mac Alpha')] },
          },
        };
      },
      openStream: () => ({ close() {} }),
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage: createMemoryStorage() });
    const page = await router.queryCatalogPage({ collection: 'sessions', limit: 10 });
    expect(page.servedBy).toBe('gw-alpha');
    expect(router.state().activeCatalogInstances.sessions).toBe('gw-alpha');
  });

  it('skips unready catalog offers, fails over on HTTP 503 to another ready mirror, and preserves trusted cache when all mirrors are unready or 503', async () => {
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();
    let mode: 'mixed' | 'all_503' | 'all_unready' = 'mixed';
    const hitInstances: string[] = [];

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => selfA,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: () => {
        if (mode === 'all_unready') {
          return [{
            offer: {
              id: 'cat-unready', service: 'catalog', instanceId: 'inst-unready', deviceId: 'dev-u',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
              metadata: { mirrorReady: false, coverage: { 'catalog/main': { a: 20 } } },
            },
            path: 'lan', rttMs: 1, observedAt: now, expiresAt: now + 60_000,
          }];
        }
        return [
          {
            offer: {
              id: 'cat-unready-lan', service: 'catalog', instanceId: 'inst-unready', deviceId: 'dev-u',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
              metadata: { coverage: { 'catalog/main': { a: 20 } } },
            },
            path: 'lan', rttMs: 1, observedAt: now, expiresAt: now + 60_000,
          },
          {
            offer: {
              id: 'cat-503-lan', service: 'catalog', instanceId: 'inst-503', deviceId: 'dev-503',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
              metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 10 } } },
            },
            path: 'lan', rttMs: 2, observedAt: now, expiresAt: now + 60_000,
          },
          {
            offer: {
              id: 'cat-good-relay', service: 'catalog', instanceId: 'inst-good', deviceId: 'dev-good',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
              metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 10 } } },
            },
            path: 'relay', rttMs: 25, observedAt: now, expiresAt: now + 60_000,
          },
        ];
      },
      async request(route) {
        hitInstances.push(route.offer.instanceId);
        if (mode === 'all_503' || route.offer.instanceId === 'inst-503') {
          return { status: 503, headers: {}, body: { error: { code: 'mirror_not_ready' } } };
        }
        return {
          status: 200, headers: {},
          body: {
            requestId: 'req-good', servingInstance: 'inst-good', revision: 'rev-1',
            coverage: { 'catalog/main': { a: 10 } }, complete: true, missingScopes: [],
            data: { items: [makeSessionRow('sid-trusted', 'Trusted Session', 'a1', 'Dev Good')] },
          },
        };
      },
      openStream: () => ({ close() {} }),
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage });
    const first = await router.queryCatalogPage({ collection: 'sessions' });
    expect(first.fromCache).toBe(false);
    expect(first.servedBy).toBe('inst-good');
    expect(first.items.map(i => i.sid)).toEqual(['sid-trusted']);
    // Must never contact unready offer; must failover past 503 inst-503 to inst-good
    expect(hitInstances).toEqual(['inst-503', 'inst-good']);

    // All ready mirrors return 503 -> preserve trusted cache
    mode = 'all_503';
    const on503 = await router.queryCatalogPage({ collection: 'sessions' });
    expect(on503.fromCache).toBe(true);
    expect(on503.preserved).toBe(true);
    expect(on503.complete).toBe(false);
    expect(on503.items.map(i => i.sid)).toEqual(['sid-trusted']);

    // Only unready mirror left -> never send request, preserve trusted cache
    const hitsBefore = hitInstances.length;
    mode = 'all_unready';
    const onUnready = await router.queryCatalogPage({ collection: 'sessions' });
    expect(hitInstances.length).toBe(hitsBefore);
    expect(onUnready.fromCache).toBe(true);
    expect(onUnready.preserved).toBe(true);
    expect(onUnready.items.map(i => i.sid)).toEqual(['sid-trusted']);
  });

  it('rejects incomplete, missing-scope, and preserved pages from overwriting an existing snapshot or advancing seenCoverage', async () => {
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();
    let responseKind: 'complete' | 'incomplete' | 'missing_scopes' | 'preserved' = 'complete';

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => selfA,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: () => [{
        offer: {
          id: responseKind === 'complete' ? 'cat-a' : 'cat-b',
          service: 'catalog',
          instanceId: responseKind === 'complete' ? 'inst-a' : 'inst-b',
          deviceId: responseKind === 'complete' ? 'dev-a' : 'dev-b',
          revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
          metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: responseKind === 'complete' ? 5 : 9 } } },
        },
        path: 'lan', observedAt: now, expiresAt: now + 60_000,
      }],
      async request(route) {
        if (responseKind === 'complete') {
          return {
            status: 200, headers: {},
            body: {
              requestId: 'ok', servingInstance: route.offer.instanceId, revision: '1',
              coverage: { 'catalog/main': { a: 5 } }, complete: true, missingScopes: [],
              data: {
                items: [
                  makeSessionRow('sid-1', 'Full One', 'a1', 'Mac A'),
                  makeSessionRow('sid-2', 'Full Two', 'a2', 'Mac A'),
                ],
              },
            },
          };
        }
        return {
          status: 200, headers: {},
          body: {
            requestId: 'bad', servingInstance: route.offer.instanceId, revision: '2',
            coverage: { 'catalog/main': { a: 9 } },
            complete: responseKind !== 'incomplete',
            missingScopes: responseKind === 'missing_scopes' ? ['dir:/offline'] : [],
            data: {
              items: [makeSessionRow('sid-1', 'Partial Only', 'a1', 'Mac B')],
              ...(responseKind === 'preserved' ? { preserved: true } : {}),
            },
          },
        };
      },
      openStream: () => ({ close() {} }),
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage });
    const initial = await router.queryCatalogPage({ collection: 'sessions' });
    expect(initial.items.map(i => i.sid)).toEqual(['sid-1', 'sid-2']);
    expect(router.state().seenCoverage).toEqual({ 'catalog/main': { a: 5 } });

    for (const kind of ['incomplete', 'missing_scopes', 'preserved'] as const) {
      responseKind = kind;
      const res = await router.queryCatalogPage({ collection: 'sessions' });
      expect(res.fromCache).toBe(true);
      expect(res.preserved).toBe(true);
      expect(res.complete).toBe(false);
      expect(res.items.map(i => i.sid)).toEqual(['sid-1', 'sid-2']);
      expect(router.getCachedPage('sessions').items.map(i => i.sid)).toEqual(['sid-1', 'sid-2']);
      expect(router.state().seenCoverage).toEqual({ 'catalog/main': { a: 5 } });
      expect(router.state().activeCatalogInstances.sessions).toBe('inst-a');

      const sw = await router.switchCatalogNode({ collection: 'sessions' });
      expect(sw.switched).toBe(false);
      expect(sw.preserved).toBe(true);
    }
  });

  it('queryCatalogCollection fetches >500 sessions and multi-page projects without truncation, preserves >200 cached items across restart, and never loses sessions on mid-pagination mirror switch or cursor loops', async () => {
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();
    const totalSessions = 650;
    const allSessions = Array.from({ length: totalSessions }, (_, idx) =>
      makeSessionRow(`sid-${idx + 1}`, `Session ${idx + 1}`, `anchor-${idx + 1}`, 'Mac A'),
    );
    const allProjects = Array.from({ length: 120 }, (_, idx) => ({
      projectId: `proj-${idx + 1}`,
      spaceId: 'space-a',
      name: `Project ${idx + 1}`,
      locationIds: [],
      locations: [],
      createdAt: 100,
      updatedAt: 200,
      archivedAt: 0,
      revision: 1,
      anchor: `p-anchor-${idx + 1}`,
    }));

    type Scenario = 'full_a' | 'switch_fail_page2' | 'switch_mid_success' | 'cursor_cycle' | 'cursor_stalled' | 'malformed';
    let scenario: Scenario = 'full_a';
    let pageCalls = 0;

    const transport: SwarmRouterTransport = {
      now: () => now,
      identity: () => selfA,
      networkEnvironment: () => ({
        online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true,
        offlineDirectAllowed: true, externalVpnActive: false,
      }),
      listRoutes: () => {
        if (scenario === 'full_a') {
          return [{
            offer: {
              id: 'cat-a', service: 'catalog', instanceId: 'inst-a', deviceId: 'dev-a',
              revision: 'r1', expiresAt: now + 60_000, major: 1, features: ['page'],
              metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 10 } } },
            },
            path: 'lan', observedAt: now, expiresAt: now + 60_000,
          }];
        }
        return [{
          offer: {
            id: 'cat-b', service: 'catalog', instanceId: 'inst-b', deviceId: 'dev-b',
            revision: 'r2', expiresAt: now + 60_000, major: 1, features: ['page'],
            metadata: { mirrorReady: true, coverage: { 'catalog/main': { a: 12 } } },
          },
          path: 'lan', observedAt: now, expiresAt: now + 60_000,
        }];
      },
      async request(route, req) {
        pageCalls += 1;
        if (scenario === 'malformed') return {
          status: 200, headers: {}, body: { servingInstance: route.offer.instanceId, complete: true,
            coverage: { 'catalog/main': { a: 12 } }, data: {} },
        };
        const body = (req.body ?? {}) as { collection?: string; afterAnchor?: string; limit?: number };
        const limit = body.limit ?? 100;
        if (body.collection === 'projects') {
          const start = body.afterAnchor ? Number(body.afterAnchor.replace('p-anchor-', '')) : 0;
          const slice = allProjects.slice(start, start + limit);
          const nextAnchor = start + slice.length < allProjects.length ? slice[slice.length - 1]!.anchor : undefined;
          return {
            status: 200, headers: {},
            body: {
              requestId: `p-${start}`, servingInstance: route.offer.instanceId, revision: 'r1',
              coverage: { 'catalog/main': { a: 10 } }, complete: true, missingScopes: [],
              data: { items: slice, ...(nextAnchor ? { nextAnchor } : {}) },
            },
          };
        }

        if (scenario === 'cursor_cycle') {
          const next = body.afterAnchor === 'loop-a' ? 'loop-b' : 'loop-a';
          return {
            status: 200, headers: {},
            body: {
              requestId: 'loop', servingInstance: route.offer.instanceId, revision: 'r2',
              coverage: { 'catalog/main': { a: 12 } }, complete: true, missingScopes: [],
              data: { items: [allSessions[0]!], nextAnchor: next },
            },
          };
        }

        if (scenario === 'cursor_stalled') {
          return {
            status: 200, headers: {},
            body: {
              requestId: 'stall', servingInstance: route.offer.instanceId, revision: 'r2',
              coverage: { 'catalog/main': { a: 12 } }, complete: true, missingScopes: [],
              data: { items: [], nextAnchor: 'never-advances' },
            },
          };
        }

        const start = body.afterAnchor ? Number(body.afterAnchor.replace('anchor-', '')) : 0;
        if (scenario === 'switch_fail_page2' && start >= 100) {
          return { status: 503, headers: {}, body: { error: { code: 'mirror_not_ready' } } };
        }
        const slice = allSessions.slice(start, start + limit);
        const nextAnchor = start + slice.length < allSessions.length ? slice[slice.length - 1]!.anchor : undefined;
        return {
          status: 200, headers: {},
          body: {
            requestId: `s-${start}`, servingInstance: route.offer.instanceId, revision: scenario === 'full_a' ? 'r1' : 'r2',
            coverage: { 'catalog/main': { a: scenario === 'full_a' ? 10 : 12 } },
            complete: true, missingScopes: [],
            data: { items: slice, ...(nextAnchor ? { nextAnchor } : {}) },
          },
        };
      },
      openStream: () => ({ close() {} }),
      async verifyAuthority() { return { valid: true, membershipEpoch: 1 }; },
    };

    const router = createSwarmServiceRouter({ transport, storage });
    // 1. Fetch >500 sessions (7 pages) + multi-page projects (deduped by projectId, NOT undefined sid!)
    const projRes = await router.queryCatalogCollection({ collection: 'projects', limit: 50 });
    expect(projRes.complete).toBe(true);
    expect(projRes.items).toHaveLength(120);

    const fullRes = await router.queryCatalogCollection({ collection: 'sessions', limit: 100 });
    expect(fullRes.complete).toBe(true);
    expect(fullRes.fromCache).toBe(false);
    expect(fullRes.items).toHaveLength(650);
    expect(router.getCachedPage('sessions').items).toHaveLength(650);

    // 2. Restart router -> offline persisted cache retains all 650 sessions (no 200-item truncation!)
    const restarted = createSwarmServiceRouter({ transport, storage });
    await restarted.hydrate();
    expect(restarted.getCachedPage('sessions').items).toHaveLength(650);
    expect(restarted.getCachedPage('projects').items).toHaveLength(120);
    scenario = 'malformed';
    const rejected = await restarted.queryCatalogCollection({ collection: 'sessions' });
    expect(rejected.complete).toBe(false);
    expect(rejected.items).toHaveLength(650);

    // 3. Mirror switch fails on page 2 with 503 -> atomic rollback preserves all 650 sessions & original coverage
    scenario = 'switch_fail_page2';
    const failedSwitch = await restarted.queryCatalogCollection({ collection: 'sessions', limit: 100 });
    expect(failedSwitch.fromCache).toBe(true);
    expect(failedSwitch.preserved).toBe(true);
    expect(failedSwitch.complete).toBe(false);
    expect(failedSwitch.items).toHaveLength(650);
    expect(restarted.getCachedPage('sessions').items).toHaveLength(650);
    expect(restarted.state().seenCoverage).toEqual({ 'catalog/main': { a: 10 } });

    // 4. Multi-step cursor loop (loop-a -> loop-b -> loop-a) terminates boundedly and preserves all 650 sessions
    pageCalls = 0;
    scenario = 'cursor_cycle';
    const looped = await restarted.queryCatalogCollection({ collection: 'sessions', limit: 100 });
    expect(pageCalls).toBeLessThanOrEqual(4);
    expect(looped.complete).toBe(false);
    expect(looped.fromCache).toBe(true);
    expect(looped.preserved).toBe(true);
    expect(looped.items).toHaveLength(650);
    expect(restarted.getCachedPage('sessions').items).toHaveLength(650);

    // 5. Empty page with non-empty nextAnchor terminates immediately and preserves all 650 sessions
    pageCalls = 0;
    scenario = 'cursor_stalled';
    const stalled = await restarted.queryCatalogCollection({ collection: 'sessions', limit: 100 });
    expect(pageCalls).toBe(1);
    expect(stalled.complete).toBe(false);
    expect(stalled.fromCache).toBe(true);
    expect(stalled.preserved).toBe(true);
    expect(stalled.items).toHaveLength(650);

    // 6. Successful mirror switch commits all 650 sessions atomically and advances coverage to {a:12}
    scenario = 'switch_mid_success';
    const switched = await restarted.queryCatalogCollection({ collection: 'sessions', limit: 100 });
    expect(switched.complete).toBe(true);
    expect(switched.fromCache).toBe(false);
    expect(switched.servedBy).toBe('inst-b');
    expect(switched.items).toHaveLength(650);
    expect(restarted.state().seenCoverage).toEqual({ 'catalog/main': { a: 12 } });
  });
});
