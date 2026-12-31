import { Effect } from 'effect';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayConfig } from '../../../core/config.ts';
import { GatewayRouter } from '../../../core/router.ts';
import { openSqliteDb } from '../../../core/sqlite.ts';
import { startGatewayServer, type GatewayServerController } from '../../../server.ts';
import { createAuthMiddleware, createAuthSecurity } from '../../auth/service.ts';
import { createSettingsStore } from '../../config/settings-store.ts';
import { createRemoteHostsService } from '../../remote-hosts/service.ts';
import { createMessageQueueService } from '../../sessions/message-queue.ts';
import { createCatalog } from '../catalog/index.ts';
import { createConfig } from '../config/index.ts';
import type { Caller, Context, Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import { startFeatures } from '../features.ts';
import type { NetworkService } from '../network/index.ts';
import { openDevicePolicies } from '../permissions.ts';
import { createUsage } from '../usage/index.ts';
import {
  createGatewayMigrationOptions,
  createLegacyMigrationGuardMiddleware,
  createMigration,
  createMigrationRuntimeGate,
  type MigrationRuntimeGate,
} from './index.ts';

function makeIdentity(deviceId: string, instanceId: string): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acct-owner',
    networkId: 'net-owner',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

function createMemoryReplica(): Replica {
  const scopes = new Map<string, Map<string, string | null>>();
  const listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  return {
    get(scope, key) {
      const val = scopes.get(scope)?.get(key);
      return val === undefined ? [] : [val];
    },
    *scan(scope, prefix) {
      const map = scopes.get(scope);
      if (!map) return;
      for (const [k, v] of map.entries()) {
        if (k.startsWith(prefix)) yield [k, [v]];
      }
    },
    async write(scope, changes: readonly Mutation[]) {
      let map = scopes.get(scope);
      if (!map) {
        map = new Map();
        scopes.set(scope, map);
      }
      const keys: string[] = [];
      for (const c of changes) {
        map.set(c.key, c.value);
        keys.push(c.key);
      }
      for (const l of listeners) l(scope, keys);
    },
    vector(scope) {
      return { local: scopes.get(scope)?.size ?? 0 };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createInteractiveTestNetwork(self: Identity) {
  const handlers = new Map<string, Handler>();
  const offers = new Map<string, Offer[]>();
  let offerSeq = 0;

  const network: Network = {
    self,
    publish(service, metadata, handler) {
      handlers.set(service, handler);
      const id = `offer-${++offerSeq}`;
      const list = offers.get(service) ?? [];
      list.push({
        id,
        service,
        deviceId: self.deviceId,
        instanceId: self.instanceId,
        revision: '1',
        metadata,
        expiresAt: Date.now() + 60_000,
      });
      offers.set(service, list);
      return () => {
        handlers.delete(service);
        const cur = offers.get(service);
        if (cur) offers.set(service, cur.filter((o) => o.id !== id));
      };
    },
    list(service) {
      return offers.get(service) ?? [];
    },
    async request(_eligible, _request) {
      return Response.json({ ok: true });
    },
  };

  return {
    network,
    invokePublished(service: string, request: Request, caller: Caller) {
      const handler = handlers.get(service);
      if (!handler) {
        return Promise.resolve(Response.json({ code: 'service_not_published', service }, { status: 404 }));
      }
      return handler(request, caller);
    },
  };
}

describe('full host migration cutover, rollback, retire, permissions gate, and restart persistence', () => {
  const cleanupDirs: string[] = [];
  const cleanupCallbacks: Array<() => Promise<void> | void> = [];

  async function makeTmpDir(prefix = 'yuri-mig-full-'): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      const fn = cleanupCallbacks.pop()!;
      await fn();
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces per-service legacy/Swarm read+write gating, crash-safe freeze, reversible rollback with active lease abort, owner-only retire, SSH/local/account/push preservation, and restart recovery', async () => {
    const dataDir = await makeTmpDir();
    const spaceDir = path.join(dataDir, 'swarm-space');
    await fs.mkdir(spaceDir, { recursive: true });

    const self = makeIdentity('dev-host', 'inst-host');
    const peerAuthorized = makeIdentity('dev-peer', 'inst-peer');
    const peerCaller = (signal?: AbortSignal): Caller => ({
      principal: peerAuthorized,
      signal: signal ?? new AbortController().signal,
    });
    const ownerCaller = (): Caller => ({
      principal: self,
      signal: new AbortController().signal,
    });

    const gwConfig = buildGatewayConfig({ dataDir, runtime: 'test' });
    const settings = createSettingsStore(gwConfig);
    await settings.persist({
      projects: [{ id: 'prj-1', path: '/work/app', label: 'App' }],
      privateRelay: { enabled: true, relayUrl: 'wss://relay.example.test/ws', extraRelayUrls: [] },
    });

    // Real auth + remoteHosts (with BOTH an SSH host and legacy relay/direct hosts!)
    const auth = createAuthSecurity(gwConfig);
    cleanupCallbacks.push(() => auth.dispose());

    const pendingPairing = await auth.pairing.create({ label: 'Pending Phone', usesRelay: true });
    const pairedSession = await auth.pairing.create({ label: 'Legacy Phone', usesRelay: true });
    const redeemedPhone = await auth.pairing.redeem({
      pairingId: pairedSession.pairing.id,
      secret: pairedSession.pairing.secret,
      clientKind: 'mobile',
      deviceName: 'Legacy Phone',
      viaRelay: true,
    });
    const directPaired = await auth.clients.createClient({
      label: 'Direct Paired Tablet',
      clientKind: 'mobile',
      authMethod: 'pairing',
      usesRelay: false,
    });
    const localDesktop = await auth.clients.createClient({
      label: 'Local Desktop',
      clientKind: 'desktop-local',
      authMethod: 'password',
      usesRelay: false,
    });
    const sshDesktop = await auth.clients.createClient({
      label: 'Managed SSH Desktop',
      clientKind: 'desktop',
      authMethod: 'password',
      usesRelay: false,
    });

    const remoteHostsDb = await openSqliteDb(path.join(dataDir, 'remote-hosts.sqlite'));
    cleanupCallbacks.push(() => remoteHostsDb.close());
    const hostList = [
      { id: 'ssh-box', name: 'SSH Linux', source: 'ssh', baseUrl: 'http://ssh.example.test', token: 'ssh-tok' },
      { id: 'relay-box', name: 'Legacy Relay Mac', source: 'relay', baseUrl: 'http://relay.example.test', token: 'relay-tok' },
      { id: 'direct-box', name: 'Legacy Manual Direct', source: 'direct', baseUrl: 'http://direct.example.test', token: 'dir-tok' },
    ];
    const remoteHosts = createRemoteHostsService({
      db: remoteHostsDb,
      config: { ...gwConfig, remoteHostsAdapter: { listHosts: () => hostList } },
      listLocalProjects: async () => [{ id: 'prj-1', path: '/work/app', label: 'App' }],
      version: '0.5.0-test',
    });
    cleanupCallbacks.push(() => remoteHosts.close());

    const mqDb = await openSqliteDb(path.join(dataDir, 'mq.sqlite'));
    cleanupCallbacks.push(() => mqDb.close());
    const mq = createMessageQueueService({ db: mqDb });
    mq.setAuthority('active', mq.getAuthority().generation);

    let relayEnabled = true;
    let simulateNextActivateCrash = false;

    const accountsPort = {
      status: async () => ({
        available: true,
        connected: true,
        self,
        devices: [
          { deviceId: self.deviceId, name: 'Host Mac', online: true, services: ['catalog', 'session', 'config', 'usage'] },
          { deviceId: peerAuthorized.deviceId, name: 'Peer Mac', online: true, services: ['catalog', 'session', 'config', 'usage'] },
        ],
      }),
    };

    const buildStack = async () => {
      const runtimeGate = createMigrationRuntimeGate({
        dataDir,
        getSettings: () => settings,
      });

      const testNet = createInteractiveTestNetwork(self);
      const policies = await openDevicePolicies(spaceDir, testNet.network);
      policies.setServiceGate(runtimeGate);
      // Grant peer access to catalog/session/config/folio/usage so we specifically test the migration serviceGate!
      const currentGrant = policies.read(peerAuthorized.deviceId);
      if (!currentGrant.allowedServices.includes('catalog')) {
        policies.update({
          deviceId: peerAuthorized.deviceId,
          access: 'read-only',
          allowedServices: ['catalog', 'folio', 'session', 'config', 'usage'],
          expectedRevision: currentGrant.policyRevision,
        });
      }

      const replica = createMemoryReplica();
      const ctx: Context = { network: policies.network, replica, dataDir: spaceDir };

      const catalog = createCatalog(ctx, {
        gatewayId: remoteHosts.hubId,
        publishServices: true,
        autoSyncOnStart: false,
        listLocalProjects: async () => [{ id: 'prj-1', path: '/work/app', label: 'App' }],
        sessionSource: {
          listSessionsPage: async () => ({
            items: [{ id: 'ses-1', directory: '/work/app', title: 'S1', time: { created: 1000, updated: 2000 } }],
            nextCursor: null,
          }),
        },
      });
      await catalog.ready();

      const configFeature = createConfig(ctx, { configPath: path.join(spaceDir, 'yuri.jsonc'), watchFile: false });
      const usageFeature = await createUsage(ctx, { mode: 'full' });

      // Publish a controllable session service through policies.network so we observe active lease abort on rollback!
      let activeSessionAborted = false;
      const unpubSession = policies.network.publish('session', { version: 1 }, async (req, caller) => {
        if (req.url.includes('/hold')) {
          return new Promise<Response>((resolve) => {
            const onAbort = () => {
              activeSessionAborted = true;
              resolve(Response.json({ aborted: true }, { status: 499 }));
            };
            if (caller.signal.aborted) {
              onAbort();
              return;
            }
            caller.signal.addEventListener('abort', onAbort, { once: true });
          });
        }
        return Response.json({ ok: true, method: req.method });
      });

      const gwMigrationOpts = createGatewayMigrationOptions({
        version: '0.5.0-test',
        auth: { clients: auth.clients, pairing: auth.pairing },
        relay: {
          isHostAllowed: () => true,
          getStatus: async () => ({ enabled: relayEnabled, state: relayEnabled ? 'connected' : 'disabled' }),
          disable: async () => {
            relayEnabled = false;
            return { enabled: false, state: 'disabled' };
          },
          stop: () => {
            relayEnabled = false;
          },
        },
        supervisor: {
          defaultInstanceId: () => 'opencode-default',
          listInstances: () => Effect.succeed([{ id: 'opencode-default', driverKind: 'opencode-builtin', label: 'Built-in' }]),
        },
        sessions: {
          index: {
            snapshot: () => ({
              directories: [{ directory: '/work/app', sessions: [{ id: 'ses-1', directory: '/work/app', title: 'S1' }] }],
            }),
            archivePage: async () => ({ data: [], cursor: { next: null } }),
          },
          messageQueue: { queue: mq },
          upstream: {
            apiBaseUrl: () => null,
            fetch: (async () => Response.json([{ id: 'ses-1', directory: '/work/app', title: 'S1' }])) as unknown as typeof fetch,
          },
        },
        assistants: {
          scheduledTasks: {
            listRuns: () => ({ runs: [], nextCursor: null, complete: true }),
          },
        },
        eventBus: {
          latestSeq: () => Effect.succeed(1),
          replaySince: () => Effect.succeed([]),
        },
        settings,
        remoteHosts,
        runtimeGate,
        serviceHooks: {
          activateSwarmIngress: async () => {
            if (simulateNextActivateCrash) {
              simulateNextActivateCrash = false;
              throw new Error('simulated_crash_before_activate');
            }
          },
        },
      });

      const migration = createMigration(ctx, {
        ...gwMigrationOpts,
        catalog,
        config: configFeature,
        usage: usageFeature,
        accounts: accountsPort,
        listVerifiedDevices: async () => (await accountsPort.status()).devices,
      });
      await migration.ready();

      // Build router with real auth middleware + legacy migration guard middleware + representative routes
      const router = new GatewayRouter();
      router.use(createAuthMiddleware(auth));
      router.use(
        createLegacyMigrationGuardMiddleware(runtimeGate, {
          auth,
          getRemoteHosts: () => remoteHosts,
        }),
      );
      router.get('/api/projects', () => Effect.succeed(Response.json({ projects: [{ id: 'prj-1' }] })));
      router.post('/api/projects', () => Effect.succeed(Response.json({ created: true })));
      router.get('/api/session', () => Effect.succeed(Response.json({ sessions: [] })));
      router.post('/api/session', () => Effect.succeed(Response.json({ id: 'new-ses' })));
      router.get('/api/hosts', () => Effect.succeed(Response.json({ hosts: hostList })));
      router.post('/api/hosts/:hostId/connect', (c) => Effect.succeed(Response.json({ connected: c.params.hostId })));
      router.get('/api/hosts/:hostId/projects', (c) => Effect.succeed(Response.json({ hostId: c.params.hostId, projects: [] })));
      router.post('/api/client-auth/pairing/sessions', () => Effect.succeed(Response.json({ created: true }, { status: 201 })));
      router.post('/api/client-auth/pairing/redeem', () => Effect.succeed(Response.json({ redeemed: true })));
      router.post('/api/yuri/relay/enable', () => Effect.succeed(Response.json({ enabled: true })));
      router.get('/api/push/vapid-public-key', () => Effect.succeed(Response.json({ key: 'vapid-ok' })));
      router.get('/auth/session', () => Effect.succeed(Response.json({ authenticated: true })));

      return {
        runtimeGate,
        testNet,
        policies,
        migration,
        router,
        isSessionAborted: () => activeSessionAborted,
        async close() {
          unpubSession();
          await migration.close();
          await usageFeature.close();
          await configFeature.close();
          await catalog.close();
          policies.close();
        },
      };
    };

    const reqAs = (router: GatewayRouter, method: string, pathname: string, headers: Record<string, string> = {}) =>
      Effect.runPromise(router.handle(new Request(`http://127.0.0.1${pathname}`, { method, headers })));

    let stack = await buildStack();
    cleanupCallbacks.push(() => stack.close());

    const phoneHeaders = {
      authorization: `Bearer ${redeemedPhone.token}`,
      'x-yuri-relay-connection': 'relay-1',
    };
    const directPairedHeaders = { authorization: `Bearer ${directPaired.token}` };
    const localDesktopHeaders = { authorization: `Bearer ${localDesktop.token}` };
    const sshDesktopHeaders = { authorization: `Bearer ${sshDesktop.token}` };

    // 1) Before cutover: both legacy paired/relay AND local/SSH work normally
    expect((await reqAs(stack.router, 'GET', '/api/projects', phoneHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'POST', '/api/projects', phoneHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'GET', '/api/session', directPairedHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'POST', '/api/session', sshDesktopHeaders)).status).toBe(200);

    const migCall = (method: string, subpath: string, body?: unknown, caller: Caller = ownerCaller()) =>
      stack.migration.handle(
        new Request(`http://127.0.0.1/api/yuri/swarm/migration${subpath}`, {
          method,
          headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        caller,
      );

    expect((await migCall('POST', '/inventory')).status).toBe(200);
    expect((await migCall('POST', '/baseline')).status).toBe(200);

    // 2) Phase 'read' cutover for 'catalog': blocks legacy paired/relay READ only, keeps legacy WRITE & blocks Swarm WRITE!
    expect((await migCall('POST', '/cutover', { service: 'catalog', phase: 'read', ownerConfirmed: true })).status).toBe(200);

    expect((await reqAs(stack.router, 'GET', '/api/projects', phoneHeaders)).status).toBe(410);
    expect((await reqAs(stack.router, 'GET', '/api/projects', directPairedHeaders)).status).toBe(410);
    expect((await reqAs(stack.router, 'POST', '/api/projects', phoneHeaders)).status).toBe(200);
    // Local & SSH unaffected!
    expect((await reqAs(stack.router, 'GET', '/api/projects', localDesktopHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'GET', '/api/projects', sshDesktopHeaders)).status).toBe(200);
    // Swarm cross-device: catalog READ allowed, catalog WRITE blocked!
    const swarmCatRead = await stack.testNet.invokePublished(
      'catalog',
      new Request('http://swarm.local/api/yuri/swarm/catalog/page?collection=projects', { method: 'GET' }),
      peerCaller(),
    );
    expect(swarmCatRead.status).not.toBe(409);
    const swarmCatWrite = await stack.testNet.invokePublished(
      'catalog',
      new Request('http://swarm.local/api/yuri/swarm/catalog/projects', { method: 'POST', body: '{}' }),
      peerCaller(),
    );
    expect(swarmCatWrite.status).toBe(409);
    expect(((await swarmCatWrite.json()) as { code: string }).code).toBe('swarm_write_not_active');
    // Replica scope for catalog is allowed while readPath === 'swarm'
    expect(stack.runtimeGate.isReplicaScopeAllowed('catalog:projects')).toBe(true);

    // 3) Crash between freezeLegacyIngress and activateSwarmIngress on 'session':
    //    Legacy session writes are FROZEN (409), Swarm cross-device session writes are BLOCKED (409),
    //    AND after a full restart, both sides remain strictly fenced with zero dual-writer!
    simulateNextActivateCrash = true;
    expect((await migCall('POST', '/cutover', { service: 'session', phase: 'both', ownerConfirmed: true })).status).toBe(500);
    expect((await reqAs(stack.router, 'POST', '/api/session', phoneHeaders)).status).toBe(409);
    expect((await reqAs(stack.router, 'POST', '/api/session', localDesktopHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'POST', '/api/session', sshDesktopHeaders)).status).toBe(200);
    expect(
      (await stack.testNet.invokePublished('session', new Request('http://swarm.local/api/session', { method: 'POST' }), peerCaller())).status,
    ).toBe(409);

    // Simulate FULL host restart — reload runtimeGate + policies + migration from disk!
    await stack.close();
    cleanupCallbacks.pop();
    stack = await buildStack();
    cleanupCallbacks.push(() => stack.close());

    expect((await reqAs(stack.router, 'POST', '/api/session', phoneHeaders)).status).toBe(409);
    expect((await reqAs(stack.router, 'POST', '/api/session', localDesktopHeaders)).status).toBe(200);
    expect(
      (await stack.testNet.invokePublished('session', new Request('http://swarm.local/api/session', { method: 'POST' }), peerCaller())).status,
    ).toBe(409);

    // Resume cutover for 'session' -> activates Swarm ingress!
    expect((await migCall('POST', '/cutover', { service: 'session', phase: 'both', ownerConfirmed: true })).status).toBe(200);
    expect((await reqAs(stack.router, 'GET', '/api/session', phoneHeaders)).status).toBe(410);
    expect((await reqAs(stack.router, 'POST', '/api/session', phoneHeaders)).status).toBe(410);
    expect(
      (await stack.testNet.invokePublished('session', new Request('http://swarm.local/api/session', { method: 'POST' }), peerCaller())).status,
    ).toBe(200);

    // 4) Start an in-flight Swarm cross-device session stream, then ROLLBACK (requires owner confirmation):
    const inFlightStream = stack.testNet.invokePublished(
      'session',
      new Request('http://swarm.local/api/session/hold', { method: 'POST' }),
      peerCaller(),
    );
    await new Promise((r) => setTimeout(r, 15));

    expect((await migCall('POST', '/rollback', { service: 'session', ownerConfirmed: false })).status).toBe(400);
    expect((await migCall('POST', '/rollback', { service: 'session', ownerConfirmed: true }, peerCaller())).status).toBe(403);

    expect((await migCall('POST', '/rollback', { service: 'session', ownerConfirmed: true })).status).toBe(200);
    const streamRes = await inFlightStream;
    expect(streamRes.status).toBe(403);
    expect(stack.isSessionAborted()).toBe(true);

    // Swarm cross-device stopped, same-device local Swarm call still works, legacy restored!
    expect(
      (await stack.testNet.invokePublished('session', new Request('http://swarm.local/api/session', { method: 'GET' }), peerCaller())).status,
    ).toBe(409);
    expect(
      (await stack.testNet.invokePublished('session', new Request('http://swarm.local/api/session', { method: 'POST' }), peerCaller())).status,
    ).toBe(409);
    expect(
      (await stack.testNet.invokePublished('session', new Request('http://swarm.local/api/session', { method: 'POST' }), ownerCaller())).status,
    ).toBe(200);
    expect((await reqAs(stack.router, 'GET', '/api/session', phoneHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'POST', '/api/session', phoneHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'POST', '/api/session', localDesktopHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'POST', '/api/session', sshDesktopHeaders)).status).toBe(200);

    // Also rollback 'catalog' -> verify Replica scope gate disables cross-device catalog sync!
    expect((await migCall('POST', '/rollback', { service: 'catalog', ownerConfirmed: true })).status).toBe(200);
    expect(stack.runtimeGate.isReplicaScopeAllowed('catalog:projects')).toBe(false);
    expect((await reqAs(stack.router, 'GET', '/api/projects', phoneHeaders)).status).toBe(200);

    // Restart again: rollback state MUST persist (Swarm cross-device stays stopped, legacy stays restored!)
    await stack.close();
    cleanupCallbacks.pop();
    stack = await buildStack();
    cleanupCallbacks.push(() => stack.close());
    expect(
      (await stack.testNet.invokePublished('session', new Request('http://swarm.local/api/session', { method: 'GET' }), peerCaller())).status,
    ).toBe(409);
    expect(stack.runtimeGate.isReplicaScopeAllowed('catalog:projects')).toBe(false);
    expect((await reqAs(stack.router, 'GET', '/api/session', phoneHeaders)).status).toBe(200);

    // 5) Re-cutover 'session' and execute owner-confirmed RETIRE (including manual host switch disable):
    expect((await migCall('POST', '/cutover', { service: 'session', phase: 'both', ownerConfirmed: true })).status).toBe(200);
    expect((await migCall('POST', '/retire', { ownerConfirmed: false })).status).toBe(400);
    expect((await migCall('POST', '/retire', { ownerConfirmed: true }, peerCaller())).status).toBe(403);

    const retRes = await migCall('POST', '/retire', { ownerConfirmed: true, entryModes: ['official'] });
    expect(retRes.status).toBe(200);
    const retJson = (await retRes.json()) as {
      ok: boolean;
      cancelledPairingIds: string[];
      revokedClientIds: string[];
      legacyRelayDisabled: boolean;
      manualHostSwitchDisabled: boolean;
      preservePush: boolean;
    };
    expect(retJson.ok).toBe(true);
    expect(retJson.cancelledPairingIds).toContain(pendingPairing.pairing.id);
    expect(retJson.revokedClientIds).toContain(redeemedPhone.client.id);
    expect(retJson.revokedClientIds).toContain(directPaired.client.id);
    expect(retJson.revokedClientIds).not.toContain(localDesktop.client.id);
    expect(retJson.revokedClientIds).not.toContain(sshDesktop.client.id);
    expect(retJson.legacyRelayDisabled).toBe(true);
    expect(retJson.manualHostSwitchDisabled).toBe(true);
    expect(retJson.preservePush).toBe(true);

    // Manual Host Switch disabled: blocks relay & direct manual hosts, PRESERVES SSH host & local /api/hosts list!
    expect((await reqAs(stack.router, 'POST', '/api/hosts/relay-box/connect', localDesktopHeaders)).status).toBe(410);
    expect((await reqAs(stack.router, 'GET', '/api/hosts/direct-box/projects', localDesktopHeaders)).status).toBe(410);
    expect((await reqAs(stack.router, 'POST', '/api/hosts/ssh-box/connect', localDesktopHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'GET', '/api/hosts/ssh-box/projects', sshDesktopHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'GET', '/api/hosts', localDesktopHeaders)).status).toBe(200);

    // Legacy pairing creation/redeem & legacy relay re-enable blocked; Account & Push preserved!
    expect((await reqAs(stack.router, 'POST', '/api/client-auth/pairing/sessions', localDesktopHeaders)).status).toBe(410);
    expect((await reqAs(stack.router, 'POST', '/api/client-auth/pairing/redeem')).status).toBe(410);
    expect((await reqAs(stack.router, 'POST', '/api/yuri/relay/enable', localDesktopHeaders)).status).toBe(410);
    expect((await reqAs(stack.router, 'GET', '/api/push/vapid-public-key', localDesktopHeaders)).status).toBe(200);
    expect((await reqAs(stack.router, 'GET', '/auth/session', localDesktopHeaders)).status).toBe(200);

    // UI state visible via /migration/gate, /migration/status, AND settings.json!
    const gateRes = await migCall('GET', '/gate');
    expect(gateRes.status).toBe(200);
    expect(await gateRes.json()).toMatchObject({
      manualHostSwitchDisabled: true,
      legacyNetworkRetired: true,
      services: {
        session: { managed: true, readPath: 'swarm', writePath: 'swarm' },
      },
    });
    const statusRes = await migCall('GET', '/status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      runtimeGate: {
        manualHostSwitchDisabled: true,
        legacyNetworkRetired: true,
      },
    });
    const savedSettings = await settings.read();
    expect(savedSettings.swarmLegacyManualHostSwitchDisabled).toBe(true);
  });

  it('boots real startGatewayServer, serves UI gate state only to owner, intercepts legacy paired/relay & disabled manual hosts while keeping local/SSH/account/push working, and recovers persisted state across real server stop + restart', async () => {
    const dataDir = await makeTmpDir('yuri-real-gw-');
    let gw: GatewayServerController | undefined;
    cleanupCallbacks.push(async () => {
      await gw?.stop();
      gw = undefined;
    });

    const remoteHostsAdapter = {
      listHosts: () => [
        { id: 'ssh-real', name: 'SSH Server', source: 'ssh', baseUrl: 'http://127.0.0.1:1', token: 'ssh-tok' },
        { id: 'relay-real', name: 'Legacy Relay', source: 'relay', baseUrl: 'http://127.0.0.1:1', token: 'relay-tok' },
      ],
    };

    // Pre-seed persisted gate state in dataDir (simulating an owner-completed cutover + manual host switch disable before restart)
    const gateSeed: MigrationRuntimeGate = createMigrationRuntimeGate({ dataDir });
    gateSeed.setReadPath('catalog', 'swarm', 'official');
    gateSeed.setWritePath('catalog', 'swarm', 3, 'official');
    gateSeed.setManualHostSwitchDisabled(true);
    gateSeed.setLegacyNetworkRetired(true);

    const startReal = () =>
      startGatewayServer({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        runtime: 'test',
        opencodeMode: 'builtin',
        opencodeWorkspaceDir: dataDir,
        attachSignals: false,
        messageQueueDispatchIntervalMs: 0,
        remoteHostsAdapter,
      });

    gw = await startReal();
    let base = `http://127.0.0.1:${gw.getPort()}`;

    const pairedClient = await gw.auth.clients.createClient({
      label: 'Paired Phone',
      clientKind: 'mobile',
      authMethod: 'pairing',
      usesRelay: true,
    });
    const localToken = await gw.ensureDesktopLocalClientToken();
    const sshDesktop = await gw.auth.clients.createClient({
      label: 'SSH Desktop',
      clientKind: 'desktop',
      authMethod: 'password',
      usesRelay: false,
    });

    // 1) UI gate endpoint: owner 200, paired/relay client 403!
    const gateOwnerRes = await fetch(`${base}/api/yuri/swarm/migration/gate`, {
      headers: { authorization: `Bearer ${localToken}` },
    });
    expect(gateOwnerRes.status).toBe(200);
    expect(await gateOwnerRes.json()).toMatchObject({
      manualHostSwitchDisabled: true,
      legacyNetworkRetired: true,
      services: {
        catalog: { managed: true, readPath: 'swarm', writePath: 'swarm', confirmedGeneration: 3 },
      },
    });
    expect(
      (await fetch(`${base}/api/yuri/swarm/migration/gate`, { headers: { authorization: `Bearer ${pairedClient.token}` } })).status,
    ).toBe(403);

    // 2) Legacy paired/relay client hitting migrated 'catalog' (/api/projects) -> 410!
    //    Local desktop & SSH desktop hitting /api/projects -> 200!
    expect(
      (await fetch(`${base}/api/projects`, {
        headers: { authorization: `Bearer ${pairedClient.token}`, 'x-yuri-relay-connection': 'relay-1' },
      })).status,
    ).toBe(410);
    expect(
      (await fetch(`${base}/api/projects`, { headers: { authorization: `Bearer ${localToken}` } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${base}/api/projects`, { headers: { authorization: `Bearer ${sshDesktop.token}` } })).status,
    ).toBe(200);

    // 3) Manual Host Switch disabled: relay-real blocked (410), ssh-real & /api/hosts preserved (200)!
    expect(
      (await fetch(`${base}/api/hosts/relay-real/projects`, { headers: { authorization: `Bearer ${localToken}` } })).status,
    ).toBe(410);
    expect(
      (await fetch(`${base}/api/hosts/ssh-real/projects`, { headers: { authorization: `Bearer ${localToken}` } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${base}/api/hosts`, { headers: { authorization: `Bearer ${localToken}` } })).status,
    ).toBe(200);

    // 4) Legacy pairing redeem & relay enable blocked (410); Account (/auth/session) & Push (/api/push/vapid-public-key) preserved!
    expect(
      (await fetch(`${base}/api/client-auth/pairing/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })).status,
    ).toBe(410);
    expect(
      (await fetch(`${base}/api/yuri/relay/enable`, {
        method: 'POST',
        headers: { authorization: `Bearer ${localToken}`, 'content-type': 'application/json' },
        body: '{}',
      })).status,
    ).toBe(410);
    expect((await fetch(`${base}/auth/session`, { headers: { authorization: `Bearer ${localToken}` } })).status).toBe(200);
    expect(
      (await fetch(`${base}/api/push/vapid-public-key`, { headers: { authorization: `Bearer ${localToken}` } })).status,
    ).toBe(200);

    // 5) Real server STOP + RESTART on the exact same dataDir: persisted gate MUST take effect immediately on boot!
    await gw.stop();
    gw = await startReal();
    base = `http://127.0.0.1:${gw.getPort()}`;

    const gateAfterRestart = await fetch(`${base}/api/yuri/swarm/migration/gate`, {
      headers: { authorization: `Bearer ${localToken}` },
    });
    expect(gateAfterRestart.status).toBe(200);
    expect(await gateAfterRestart.json()).toMatchObject({
      manualHostSwitchDisabled: true,
      legacyNetworkRetired: true,
      services: {
        catalog: { managed: true, readPath: 'swarm', writePath: 'swarm', confirmedGeneration: 3 },
      },
    });
    expect(
      (await fetch(`${base}/api/projects`, {
        headers: { authorization: `Bearer ${pairedClient.token}`, 'x-yuri-relay-connection': 'relay-1' },
      })).status,
    ).toBe(410);
    expect(
      (await fetch(`${base}/api/hosts/relay-real/projects`, { headers: { authorization: `Bearer ${localToken}` } })).status,
    ).toBe(410);
    expect(
      (await fetch(`${base}/api/hosts/ssh-real/projects`, { headers: { authorization: `Bearer ${localToken}` } })).status,
    ).toBe(200);
  }, 20_000);

  it.skipIf(!process.env.YURI_FOLIO_LIB_PATH || typeof (globalThis as Record<string, unknown>).Bun === 'undefined')(
    'wires runtimeGate end-to-end through real startFeatures + native libfolio replica and openDevicePolicies',
    async () => {
      const dataDir = await makeTmpDir('yuri-mig-features-');
      const spaceDir = path.join(dataDir, 'space');
      await fs.mkdir(spaceDir, { recursive: true });
      const self = makeIdentity('dev-feat', 'inst-feat');
      const peer = makeIdentity('dev-peer2', 'inst-peer2');

      const runtimeGate = createMigrationRuntimeGate({ dataDir });
      const testNet = createInteractiveTestNetwork(self);
      const policies = await openDevicePolicies(spaceDir, testNet.network);
      cleanupCallbacks.push(() => policies.close());
      policies.update({
        deviceId: peer.deviceId,
        access: 'read-only',
        allowedServices: ['catalog', 'folio', 'usage', 'config'],
        expectedRevision: 0,
      });

      const accounts: NetworkService = {
        ready: async () => {},
        getNetwork: () => null,
        status: async () => ({
          available: true,
          connected: true,
          self,
          devices: [
            { deviceId: self.deviceId, name: 'Host', online: true },
            { deviceId: peer.deviceId, name: 'Peer', online: true },
          ],
        }),
        onIdentityChange: () => () => {},
        getObservations: () => [],
        observe: () => () => {},
        handleHttp: async () => Response.json({ ok: true }),
        setRelayTransit: async () => {},
        close: async () => {},
      } as unknown as NetworkService;

      const gwConfig = buildGatewayConfig({ dataDir, runtime: 'test' });
      const settings = createSettingsStore(gwConfig);
      const features = await startFeatures(policies.network, spaceDir, new AbortController().signal, policies, {
        accounts,
        migration: createGatewayMigrationOptions({
          version: '0.5.0-test',
          settings,
          runtimeGate,
        }),
      });
      cleanupCallbacks.push(() => features.close());

      const ownerCaller: Caller = { principal: self, signal: new AbortController().signal };
      const peerCaller: Caller = { principal: peer, signal: new AbortController().signal };

      // Switch catalog readPath -> swarm via real startFeatures migration route
      const readCut = await features.handle(
        new Request('http://127.0.0.1/api/yuri/swarm/migration/cutover', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ service: 'catalog', phase: 'read', ownerConfirmed: true }),
        }),
        ownerCaller,
      );
      expect(readCut.status).toBe(200);
      // Cross-device catalog write is blocked while readPath=swarm & writePath=legacy
      const blockedWrite = await testNet.invokePublished(
        'catalog',
        new Request('http://swarm.local/api/yuri/swarm/catalog/projects', { method: 'POST', body: '{}' }),
        peerCaller,
      );
      expect(blockedWrite.status).toBe(409);

      // Rollback catalog -> cross-device catalog read is now blocked too!
      const rb = await features.handle(
        new Request('http://127.0.0.1/api/yuri/swarm/migration/rollback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ service: 'catalog', ownerConfirmed: true }),
        }),
        ownerCaller,
      );
      expect(rb.status).toBe(200);
      const blockedRead = await testNet.invokePublished(
        'catalog',
        new Request('http://swarm.local/api/yuri/swarm/catalog/page?collection=projects', { method: 'GET' }),
        peerCaller,
      );
      expect(blockedRead.status).toBe(409);
    },
  );
});
