import { describe, expect, it, vi } from 'vitest';
import { createSwarmServiceRouter, type SwarmRouterTransport, type SwarmServiceRequest } from './swarm-service-router';
import { SwarmError, type SwarmIdentity, type SwarmNetworkEnvironment, type SwarmRoute, type SwarmStatus } from './swarm-types';
import {
  connectMobileCatalogDevice,
  fetchMobileSwarmCatalogSnapshot,
  lookupMobileSession,
  mutateMobileSwarmCatalog,
  openMobileSwarmSessionPage,
  reconcileMobileSwarmSessionReceipt,
  sendMobileSwarmSessionCommand,
  subscribeMobileSwarmCatalogWatch,
} from './mobile-swarm-client';

const mobileIdentity: SwarmIdentity = {
  issuerId: 'iss-1',
  accountId: 'acc-1',
  networkId: 'net-1',
  appId: 'yuri',
  deviceId: 'dev-phone',
  instanceId: 'inst-phone',
};

const onlineEnv: SwarmNetworkEnvironment = {
  online: true,
  transportType: 'wifi',
  lanAllowed: true,
  relayAllowed: true,
  offlineDirectAllowed: false,
  externalVpnActive: false,
};

function makeRoute(
  service: string,
  deviceId: string,
  instanceId: string,
  path: SwarmRoute['path'] = 'lan',
  extraMeta: Record<string, unknown> = {},
): SwarmRoute {
  return {
    offer: {
      id: `offer-${service}-${deviceId}-${instanceId}-${path}`,
      service,
      instanceId,
      deviceId,
      revision: '1',
      expiresAt: Date.now() + 60_000,
      major: 1,
      metadata: {
        spaceId: 'space-1',
        coverage: { projects: { [deviceId]: 1 }, 'sessions:active': { [deviceId]: 1 } },
        ...extraMeta,
      },
    },
    path,
    endpoint: `http://127.0.0.1:9000/${deviceId}`,
    observedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
}

function makeStatus(): SwarmStatus {
  return {
    available: true,
    connected: true,
    accountState: 'active',
    self: mobileIdentity,
    membershipEpoch: 1,
    devices: [
      { deviceId: 'dev-phone', name: 'iPhone 16', online: true, services: [] },
      { deviceId: 'dev-mac', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
      { deviceId: 'dev-linux', name: 'Linux Box', online: true, services: ['catalog', 'session'] },
    ],
    vpnFree: true,
  };
}

describe('mobile-swarm-client (Y3 single-hop named services)', () => {
  it('looks up an uncached linked session by ID and drops a late response after an account switch', async () => {
    let current = true;
    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity, networkEnvironment: () => onlineEnv,
      listRoutes: () => [makeRoute('catalog', 'dev-mac', 'gw-mac')],
      openStream: () => ({ close() {} }), verifyAuthority: async () => ({ valid: true }),
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        expect(req).toEqual({ service: 'catalog', method: 'POST', path: '/lookup', body: { sid: 'linked' } });
        current = false;
        return { status: 200, headers: {}, body: { data: { session: { sid: 'linked' } } } as T };
      },
    };
    const deps = { router: null, transport, status: makeStatus() };
    expect(await lookupMobileSession(deps, 'linked', () => current)).toBeUndefined();
    expect(await lookupMobileSession(deps, 'linked', () => true)).toMatchObject({ data: { session: { sid: 'linked' } } });
  });
  it('contacts only the selected computer and rejects stale or misdirected responses', async () => {
    const calls: string[] = [];
    let serving = 'dev-mac';
    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity, networkEnvironment: () => onlineEnv,
      listRoutes: () => [makeRoute('catalog', 'dev-linux', 'gw-linux'), makeRoute('catalog', 'dev-mac', 'gw-mac')],
      openStream: () => ({ close() {} }), verifyAuthority: async () => ({ valid: true }),
      async request<T>(route: SwarmRoute) {
        calls.push(route.offer.deviceId);
        return { status: 200, headers: {}, body: { servingInstance: { deviceId: serving, gatewayId: 'gw-mac' } } as T };
      },
    };
    const deps = { router: null, transport, status: makeStatus() };
    expect(await connectMobileCatalogDevice(deps, 'dev-mac', () => true)).toBe(true);
    expect(await connectMobileCatalogDevice(deps, 'dev-mac', () => calls.length < 2)).toBe(false);
    serving = 'dev-linux';
    expect(await connectMobileCatalogDevice(deps, 'dev-mac', () => true)).toBe(false);
    expect(await connectMobileCatalogDevice(deps, 'dev-phone', () => true)).toBe(false);
    expect(await connectMobileCatalogDevice({ ...deps, status: { ...deps.status, accountState: 'revoked' } }, 'dev-mac', () => true)).toBe(false);
    expect(calls).toEqual(['dev-mac', 'dev-mac', 'dev-mac']);
  });
  it('fetches catalog projects, sessions, and tasks via router and resolves verified device names only', async () => {
    const routesByService = new Map<string, SwarmRoute[]>([
      ['catalog', [makeRoute('catalog', 'dev-mac', 'gw-mac', 'lan')]],
      ['session', [makeRoute('session', 'dev-mac', 'gw-mac', 'lan')]],
    ]);
    const calls: SwarmServiceRequest[] = [];
    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => routesByService.get(service) ?? [],
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        calls.push(req);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const collection = String(body.collection ?? 'sessions');
        if (collection === 'projects') {
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'r-p',
              servingInstance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
              revision: '5',
              coverage: { projects: { 'dev-mac': 1 }, 'sessions:active': { 'dev-mac': 1 } },
              complete: true,
              missingScopes: [],
              data: {
                items: [
                  {
                    projectId: 'proj-yuri',
                    spaceId: 'space-1',
                    name: 'Yuri',
                    locationIds: ['loc-1'],
                    locations: [
                      {
                        locationId: 'loc-1',
                        spaceId: 'space-1',
                        projectId: 'proj-yuri',
                        instance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
                        workspaceRef: 'ws://yuri',
                        createdAt: 100,
                        updatedAt: 200,
                      },
                    ],
                    createdAt: 100,
                    updatedAt: 200,
                    archivedAt: 0,
                    revision: 5,
                    anchor: 'proj-yuri',
                  },
                ],
              },
            } as T,
          };
        }
        if (collection === 'sessions' || collection === 'tasks') {
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'r-s',
              servingInstance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
              revision: '5',
              coverage: { projects: { 'dev-mac': 1 }, 'sessions:active': { 'dev-mac': 1 } },
              complete: true,
              missingScopes: [],
              data: {
                items: [
                  {
                    sid: 'sid-mac-1',
                    spaceId: 'space-1',
                    projectId: 'proj-yuri',
                    locationId: 'loc-1',
                    title: 'Fix mobile swarm chat',
                    sourceDeviceName: 'dev-mac',
                    writer: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default', epoch: 2 },
                    contentRevision: 3,
                    activityUpdatedAt: 500,
                    createdAt: 100,
                    updatedAt: 500,
                    archivedAt: 0,
                    pinnedAt: 400,
                    readWatermark: 100,
                    manualUnread: false,
                    hasReplica: false,
                    replicaRefs: [],
                    partitionScope: 'sessions:active',
                    anchor: 'a1',
                  },
                ],
              },
            } as T,
          };
        }
        return {
          status: 200,
          headers: {},
          body: {
            requestId: 'r-empty',
            servingInstance: 'gw-mac',
            revision: '5',
            coverage: {},
            complete: true,
            missingScopes: [],
            data: { items: [] },
          } as T,
        };
      },
      openStream: () => ({ close: () => {} }),
      verifyAuthority: async () => ({ valid: true, membershipEpoch: 1 }),
    };
    const router = createSwarmServiceRouter({ transport });
    const startWatch = vi.fn(async () => {});

    const snap = await fetchMobileSwarmCatalogSnapshot({
      router,
      transport,
      startWatch,
      status: makeStatus(),
    });

    expect(snap.active).toBe(true);
    expect(snap.offline).toBe(false);
    expect(snap.projects).toHaveLength(1);
    expect(snap.projects[0]?.projectId).toBe('proj-yuri');
    expect(snap.projects[0]?.locations[0]?.sourceDeviceName).toBe('Mac Studio');
    expect(snap.sessions).toHaveLength(1);
    // Raw deviceId in sourceDeviceName must be replaced by verified device name
    expect(snap.sessions[0]?.sourceDeviceName).toBe('Mac Studio');
    expect(snap.sessions[0]?.writer.epoch).toBe(2);
    expect(calls.every(c => c.service === 'catalog' && c.path === '/page')).toBe(true);
  });

  it('opens session single-hop directly against authoritative writer and falls back to verified read-only replica when writer is offline', async () => {
    const macRoute = makeRoute('session', 'dev-mac', 'gw-mac', 'lan');
    const linuxReplicaRoute = makeRoute('session', 'dev-linux', 'gw-linux', 'relay');
    let sessionRoutes: SwarmRoute[] = [macRoute, linuxReplicaRoute];
    const requestedTargets: Array<{ deviceId: string; instanceId: string; path: string; body: Record<string, unknown> }> = [];

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'session' ? sessionRoutes : []),
      async request<T>(route: SwarmRoute, req: SwarmServiceRequest) {
        requestedTargets.push({
          deviceId: route.offer.deviceId,
          instanceId: route.offer.instanceId,
          path: req.path,
          body: (req.body ?? {}) as Record<string, unknown>,
        });
        if (route.offer.deviceId === 'dev-mac') {
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'open-1',
              servingInstance: { deviceId: 'dev-mac', gatewayId: 'gw-mac', runtimeId: 'default' },
              data: {
                sid: 'sid-mac-1',
                page: [
                  { info: { id: 'm1', role: 'user' }, parts: [{ type: 'text', text: 'Hello Mac Studio' }] },
                  { info: { id: 'm2', role: 'assistant' }, parts: [{ type: 'text', text: 'Single-hop live reply' }] },
                ],
                next: 'cursor-older-1',
                writerEpoch: 3,
                contentRevision: 9,
                eventCut: 14,
                liveState: { status: 'running', pendingPermissions: [{ id: 'perm-1' }] },
                readOnly: false,
                sourceDeviceName: 'Mac Studio',
              },
            } as T,
          };
        }
        return {
          status: 200,
          headers: {},
          body: {
            requestId: 'open-replica',
            servingInstance: { deviceId: 'dev-linux', gatewayId: 'gw-linux', runtimeId: 'default' },
            data: {
              sid: 'sid-mac-1',
              page: [{ id: 'r1', role: 'assistant', text: 'Replica snapshot only' }],
              next: null,
              writerEpoch: 3,
              contentRevision: 8,
              eventCut: null,
              readOnly: true,
            },
          } as T,
        };
      },
      openStream: () => ({ close: () => {} }),
      verifyAuthority: async () => ({ valid: true }),
    };

    const router = createSwarmServiceRouter({ transport });
    const deps = { router, transport, startWatch: vi.fn(async () => {}), status: makeStatus() };
    const target = { deviceId: 'dev-mac', instanceId: 'gw-mac' };

    // 1. Writer online -> single-hop directly to dev-mac, NOT dev-linux
    const live = await openMobileSwarmSessionPage(deps, target, { sid: 'sid-mac-1', limit: 20 });
    expect(requestedTargets).toHaveLength(1);
    expect(requestedTargets[0]?.deviceId).toBe('dev-mac');
    expect(requestedTargets[0]?.path).toBe('/open');
    expect(live.readOnly).toBe(false);
    expect(live.writerEpoch).toBe(3);
    expect(live.eventCut).toBe(14);
    expect(live.next).toBe('cursor-older-1');
    expect(live.messages.map(m => m.text)).toEqual(['Hello Mac Studio', 'Single-hop live reply']);
    expect(live.liveState?.status).toBe('running');

    // 2. Writer offline -> falls back to verified read-only replica on dev-linux with allowReplica: true
    sessionRoutes = [linuxReplicaRoute];
    const replica = await openMobileSwarmSessionPage(deps, target, { sid: 'sid-mac-1', limit: 20 });
    expect(requestedTargets[1]?.deviceId).toBe('dev-linux');
    expect(requestedTargets[1]?.body.allowReplica).toBe(true);
    expect(replica.readOnly).toBe(true);
    expect(replica.liveState).toBeUndefined();
    expect(replica.messages.map(m => m.text)).toEqual(['Replica snapshot only']);
  });

  it('submits commands via router single-hop and reconciles receipt on delivery_unknown without blind retry', async () => {
    const macRoute = makeRoute('session', 'dev-mac', 'gw-mac', 'lan');
    let commandCalls = 0;
    let receiptCalls = 0;

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'session' ? [macRoute] : []),
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        if (req.path === '/command') {
          commandCalls += 1;
          throw new SwarmError('delivery_unknown', 'Connection reset after write');
        }
        if (req.path === '/receipt') {
          receiptCalls += 1;
          return {
            status: 200,
            headers: {},
            body: {
              requestId: 'rec-1',
              servingInstance: 'gw-mac',
              data: {
                status: 'completed',
                receipt: { nativeInputId: 'native-msg-42' },
              },
            } as T,
          };
        }
        throw new SwarmError('unavailable');
      },
      openStream: () => ({ close: () => {} }),
      verifyAuthority: async () => ({ valid: true }),
    };

    const router = createSwarmServiceRouter({ transport });
    const deps = { router, transport, startWatch: vi.fn(async () => {}), status: makeStatus() };
    const result = await sendMobileSwarmSessionCommand(
      deps,
      { deviceId: 'dev-mac', instanceId: 'gw-mac' },
      {
        sid: 'sid-mac-1',
        commandId: 'cmd-1',
        writerEpoch: 2,
        kind: 'prompt',
        inputId: 'cmd-1',
        body: { text: 'Check receipt reconciliation' },
      },
    );

    // Must NOT resend /command; must reconcile /receipt once
    expect(commandCalls).toBe(1);
    expect(receiptCalls).toBe(1);
    expect(result.status).toBe('admitted');
    expect(result.reconciled).toBe(true);
    expect(router.pendingCommands()).toHaveLength(0);
  });

  it('subscribes to catalog /watch SSE and sends catalog /mutate over named catalog service', async () => {
    const catRoute = makeRoute('catalog', 'dev-mac', 'gw-mac', 'lan');
    let streamCb: Parameters<SwarmRouterTransport['openStream']>[2] | null = null;
    const mutated: unknown[] = [];

    const transport: SwarmRouterTransport = {
      identity: () => mobileIdentity,
      networkEnvironment: () => onlineEnv,
      listRoutes: service => (service === 'catalog' ? [catRoute] : []),
      async request<T>(_route: SwarmRoute, req: SwarmServiceRequest) {
        if (req.service === 'catalog' && req.path === '/mutate') {
          mutated.push(req.body);
          return { status: 200, headers: {}, body: { ok: true } as T };
        }
        return { status: 404, headers: {}, body: {} as T };
      },
      openStream(_route, req, callbacks) {
        expect(req.service).toBe('catalog');
        expect(req.path).toBe('/watch');
        streamCb = callbacks;
        return { close: () => {} };
      },
      verifyAuthority: async () => ({ valid: true }),
    };

    const router = createSwarmServiceRouter({ transport });
    const deps = { router, transport, startWatch: vi.fn(async () => {}), status: makeStatus() };
    const frames: string[] = [];
    const stop = subscribeMobileSwarmCatalogWatch(deps, {
      onFrame: frame => frames.push(frame.event),
    });

    streamCb?.onReady(catRoute);
    streamCb?.onEvent({ type: 'ready', data: { revision: 1, coverage: {} } });
    streamCb?.onEvent({ type: 'changed', data: { scope: 'sessions:active', revision: 2, keys: ['sid-mac-1'], vector: { 'dev-mac': 2 } } });
    expect(frames).toEqual(['ready', 'changed']);

    const ok = await mutateMobileSwarmCatalog(deps, { action: 'setPinned', sid: 'sid-mac-1', pinned: true });
    expect(ok).toBe(true);
    expect(mutated).toEqual([{ action: 'setPinned', sid: 'sid-mac-1', pinned: true }]);

    const receipt = await reconcileMobileSwarmSessionReceipt(
      { ...deps, transport: { ...transport, listRoutes: () => [] } },
      { deviceId: 'dev-mac', instanceId: 'gw-mac' },
      { sid: 'sid-mac-1', commandId: 'missing' },
    );
    expect(receipt.status).toBe('unknown');
    stop();
  });
});
