import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayConfig } from '../../../core/config.ts';
import { openSqliteDb } from '../../../core/sqlite.ts';
import { createPairingStore, createRemoteClientStore, isClientActive } from '../../auth/client-auth.ts';
import { createSettingsStore } from '../../config/settings-store.ts';
import type { CanonicalEventBusService } from '../../../core/event-bus.ts';
import type { AuthSecurity } from '../../auth/service.ts';
import type { AssistantsAndAutomationServices } from '../../assistants/index.ts';
import type { RelayHost } from '../../relay/service.ts';
import type { createRemoteHostsService } from '../../remote-hosts/service.ts';
import type { SessionDomainServices } from '../../sessions/index.ts';
import type { RuntimeSupervisorService } from '../../../runtime/supervisor.ts';
import { createMessageQueueService } from '../../sessions/message-queue.ts';
import type { Caller, Context, Identity, Mutation, Network, Replica } from '../contracts.ts';
import { createCatalog } from '../catalog/index.ts';
import { createConfig } from '../config/index.ts';
import { createUsage } from '../usage/index.ts';
import { createGatewayMigrationOptions, createMigration, type GatewayMigrationDeps } from './index.ts';

// Compile-time contract check: real server.ts services & workspaceReg MUST be directly assignable to GatewayMigrationDeps!
function _assertServerTypesAssignable(deps: {
  readonly version: string;
  readonly auth: AuthSecurity;
  readonly relay: RelayHost;
  readonly supervisor: RuntimeSupervisorService;
  readonly sessions: SessionDomainServices;
  readonly assistants: AssistantsAndAutomationServices;
  readonly eventBus: CanonicalEventBusService;
  readonly settings: ReturnType<typeof createSettingsStore>;
  readonly remoteHosts: ReturnType<typeof createRemoteHostsService>;
}): GatewayMigrationDeps {
  return deps;
}
void _assertServerTypesAssignable;

function makeIdentity(deviceId: string, instanceId: string): Identity {
  return {
    issuerId: 'issuer-gw',
    accountId: 'acct-gw',
    networkId: 'net-gw',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

function createMemoryReplica(): Replica {
  const scopes = new Map<string, Map<string, string | null>>();
  const vectors = new Map<string, Record<string, number>>();
  const listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  let seq = 0;
  return {
    get(scope, key) {
      const m = scopes.get(scope);
      return m && m.has(key) ? [m.get(key) ?? null] : [];
    },
    *scan(scope, prefix) {
      const m = scopes.get(scope);
      if (!m) return;
      for (const [k, v] of m.entries()) {
        if (!prefix || k.startsWith(prefix)) yield [k, [v]] as [string, readonly (string | null)[]];
      }
    },
    async write(scope, changes: readonly Mutation[]) {
      let m = scopes.get(scope);
      if (!m) {
        m = new Map();
        scopes.set(scope, m);
      }
      const keys: string[] = [];
      for (const c of changes) {
        m.set(c.key, c.value);
        keys.push(c.key);
      }
      seq += 1;
      vectors.set(scope, { ...(vectors.get(scope) ?? {}), local: seq });
      for (const l of listeners) l(scope, keys);
    },
    vector(scope) {
      return { ...(vectors.get(scope) ?? {}) };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createTestNetwork(self: Identity): Network {
  return {
    self,
    list: () => [],
    publish: () => () => {},
    request: async () => new Response('ok', { status: 200 }),
  };
}

function ownerCaller(self: Identity): Caller {
  return { principal: self, signal: new AbortController().signal };
}

describe('swarm migration gateway adapter & fail-closed guarantees', () => {
  const cleanupDirs: string[] = [];
  const cleanupCallbacks: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      try {
        await cleanupCallbacks.pop()?.();
      } catch {
        // ignore cleanup error
      }
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTmpDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-mig-gw-'));
    cleanupDirs.push(dir);
    return dir;
  }

  it('fails closed whenever required hooks or dependencies are missing (never reports success without executing)', async () => {
    const dataDir = await makeTmpDir();
    const self = makeIdentity('dev-fail', 'inst-fail');
    const context: Context = { network: createTestNetwork(self), replica: createMemoryReplica(), dataDir };

    const m = createMigration(context, {});
    cleanupCallbacks.push(() => m.close());
    await m.ready();

    // Missing inventorySource -> must NOT report complete: true
    const inv = await m.runInventory();
    expect(inv.complete).toBe(false);
    expect(inv.failedSources.length).toBeGreaterThan(0);
    expect(inv.failedSources[0]?.reason).toBe('inventory_source_missing');

    // Missing legacyPages -> must NOT report complete: true
    const base = await m.runBaseline();
    expect(base.complete).toBe(false);
    expect(base.incompletePartitions).toContain('legacy_pages_missing');

    // Missing serviceHooks -> read & write cutover MUST fail with service_hook_missing
    const readCut = await m.cutoverService({ service: 'session', phase: 'read', ownerConfirmed: true, caller: self });
    expect(readCut.ok).toBe(false);
    expect(readCut.code).toBe('service_hook_missing');

    const writeCut = await m.cutoverService({ service: 'session', phase: 'write', ownerConfirmed: true, caller: self });
    expect(writeCut.ok).toBe(false);
    expect(writeCut.code).toBe('service_hook_missing');

    // Missing legacyNetworkControl -> retire MUST fail closed (503 via HTTP)
    const retRes = await m.handle(
      new Request('http://localhost/api/yuri/swarm/migration/retire', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerConfirmed: true }),
      }),
      ownerCaller(self),
    );
    expect(retRes.status).toBe(503);
    const retJson = (await retRes.json()) as { ok: boolean; code: string };
    expect(retJson.ok).toBe(false);
    expect(['legacy_network_control_missing', 'swarm_entry_verifier_missing']).toContain(retJson.code);

    // Self-asserted verification / bypass claims in HTTP payload MUST be rejected with 403!
    for (const forgedBody of [
      { ownerConfirmed: true, verified: true },
      { ownerConfirmed: true, allowPartialRetire: true },
      { ownerConfirmed: true, verifiedEntryModes: ['official'] },
      { ownerConfirmed: true, verifiedDevices: ['dev-other'] },
    ]) {
      const spoofRes = await m.handle(
        new Request('http://localhost/api/yuri/swarm/migration/retire', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(forgedBody),
        }),
        ownerCaller(self),
      );
      expect(spoofRes.status).toBe(403);
    }

    // Request claiming legacyHostId: 'self' with mismatched gatewayId + verified: true MUST be frozen, never verified!
    const spoofEnroll = await m.handle(
      new Request('http://localhost/api/yuri/swarm/migration/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entries: [
            {
              legacyHubId: 'hub-forged',
              legacyHostId: 'self',
              legacyResourceId: 'prj-forged',
              resourceKind: 'project',
              gatewayId: 'gw-wrong',
              deviceId: 'dev-wrong',
              verified: true,
            },
          ],
        }),
      }),
      ownerCaller(self),
    );
    expect(spoofEnroll.status).toBe(200);
    const enrollJson = (await spoofEnroll.json()) as { verifiedCount: number; frozenCount: number };
    expect(enrollJson.verifiedCount).toBe(0);
    expect(enrollJson.frozenCount).toBe(1);
  });

  it('wires real Gateway services via createGatewayMigrationOptions without breaking local queue, SSH/remoteHosts, or tasks, and supports rollback & scoped retirement', async () => {
    const dataDir = await makeTmpDir();
    const self = makeIdentity('dev-gw', 'inst-gw');
    const replica = createMemoryReplica();
    const context: Context = { network: createTestNetwork(self), replica, dataDir };

    // Real settings store + project
    const gwConfig = buildGatewayConfig({ dataDir, runtime: 'test' });
    const settings = createSettingsStore(gwConfig);
    await settings.persist({
      projects: [{ id: 'prj-local-1', path: '/work/demo', label: 'Demo' }],
      privateRelay: { enabled: true, relayUrl: 'wss://relay.example.test/ws', extraRelayUrls: [] },
    });

    // Real auth pairing + remote client stores:
    // 1) pending pairing, 2) legacy relay paired phone, 3) managed SSH desktop bearer (MUST NOT be revoked!)
    const clients = createRemoteClientStore(path.join(dataDir, 'remote-clients.json'));
    const pairing = createPairingStore(path.join(dataDir, 'pairings.json'), clients);
    const pPending = await pairing.create({ label: 'Pending Phone', usesRelay: true });
    const pUsed = await pairing.create({ label: 'Paired Phone', usesRelay: true });
    const redeemed = await pairing.redeem({
      pairingId: pUsed.pairing.id,
      secret: pUsed.pairing.secret,
      clientKind: 'mobile',
      deviceName: 'Old Phone',
      viaRelay: true,
    });
    const managedSshDesktop = await clients.createClient({
      label: 'Managed SSH Desktop',
      clientKind: 'desktop',
      authMethod: 'password',
      usesRelay: false,
    });

    // Real SQLite-backed MessageQueue (inspects pending commands, NEVER globally paused permanently!)
    const mqDb = await openSqliteDb(path.join(dataDir, 'mq.sqlite'));
    cleanupCallbacks.push(() => mqDb.close());
    const mq = createMessageQueueService({ db: mqDb });
    mq.setAuthority('active', mq.getAuthority().generation);
    const admitted = mq.admit({
      requestID: 'req-mq-1',
      scope: { directory: '/work/demo', sessionID: 'ses-gw-1' },
      item: {
        queueItemID: 'qi-mq-1',
        operationID: 'op-mq-1',
        messageID: 'msg-mq-1',
        content: 'pending legacy prompt',
        attachments: [],
        attachmentIssues: [],
        createdAt: 1000,
      },
    });

    let relayEnabled = true;
    let questionAutoEnabled = true;
    let manualHostSwitchDisabled = false;
    const disconnectedClients: string[] = [];
    let taskRunning = true;
    let activeReadTarget: 'legacy' | 'swarm' = 'legacy';
    let activeWriteTarget: 'legacy' | 'frozen' | 'swarm' = 'legacy';

    const legacySessions = [
      { id: 'ses-gw-1', directory: '/work/demo', projectID: 'ws-demo', title: 'GW Session 1', time: { created: 1000, updated: 2000 } },
    ];
    const archivedSession = {
      id: 'ses-gw-archived-1',
      directory: '/work/demo',
      projectID: 'ws-demo',
      title: 'Archived Session',
      time: { created: 500, updated: 800, archived: 900 },
    };
    const upstreamFetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/api/session') {
        return Response.json(legacySessions);
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    }) as unknown as typeof fetch;

    const catalog = createCatalog(context, {
      gatewayId: 'hub-gw-1',
      deviceName: 'GW Mac',
      publishServices: false,
      autoSyncOnStart: false,
      listLocalProjects: async () => [{ id: 'prj-local-1', path: '/work/demo', label: 'Demo' }],
      sessionSource: {
        listSessionsPage: async () => ({ items: legacySessions, nextCursor: null }),
      },
    });
    cleanupCallbacks.push(() => catalog.close());
    await catalog.ready();

    const configFeature = createConfig(context, { configPath: path.join(dataDir, 'yuri.jsonc'), watchFile: false });
    cleanupCallbacks.push(() => configFeature.close());
    const usageFeature = await createUsage(context, { mode: 'full' });
    cleanupCallbacks.push(() => usageFeature.close());

    const baseGatewayDeps = {
      version: '0.5.0-alpha.1',
      auth: { clients, pairing },
      relay: {
        isHostAllowed: () => true,
        getStatus: async () => ({ enabled: relayEnabled, state: relayEnabled ? 'connected' : 'disabled' }),
        disable: async () => {
          relayEnabled = false;
          await settings.persist((cur) => ({
            ...cur,
            privateRelay: { ...(cur.privateRelay as Record<string, unknown>), enabled: false },
          }));
          return { enabled: false, state: 'disabled' };
        },
        stop: () => {
          relayEnabled = false;
        },
      },
      supervisor: {
        defaultInstanceId: () => 'opencode-default',
        listInstances: () =>
          Effect.succeed([{ id: 'opencode-default', driverKind: 'opencode-builtin', label: 'Built-in' }]),
      },
      sessions: {
        index: {
          snapshot: () => ({
            directories: [{ directory: '/work/demo', sessions: legacySessions }],
          }),
          // Exact real SessionIndexApi.archivePage signature & { data, cursor: { next } } shape!
          archivePage: async (cursor: string | null, _includeTasks: boolean, _directory?: string) =>
            cursor === null
              ? { data: [archivedSession], cursor: { next: null } }
              : { data: [], cursor: { next: null } },
        },
        messageQueue: { queue: mq },
        upstream: { apiBaseUrl: () => null, fetch: upstreamFetch },
      },
      assistants: {
        scheduledTasks: {
          listRuns: () => ({
            runs: taskRunning
              ? [{ runId: 'run-1', taskId: 'task-1', projectId: 'prj-local-1', status: 'running' }]
              : [{ runId: 'run-1', taskId: 'task-1', projectId: 'prj-local-1', status: 'success' }],
            nextCursor: null,
            complete: true,
          }),
        },
        policies: {
          question: {
            syncEnabled: (enabled: boolean) => {
              questionAutoEnabled = enabled;
            },
          },
        },
      },
      eventBus: {
        latestSeq: () => Effect.succeed(10),
        replaySince: () => Effect.succeed([]),
      },
      settings,
      remoteHosts: {
        hubId: 'hub-gw-1',
        list: async () => ({
          supported: true,
          hubId: 'hub-gw-1',
          hosts: [{ id: 'ssh-1', name: 'Linux Box', instanceId: 'inst-linux-1' }],
        }),
        projects: () => [],
        disconnectClient: (id: string) => {
          disconnectedClients.push(id);
        },
      },
      selfHostedDirectoryUrl: 'https://tandem.self.example',
    };

    // A) Without explicit serviceHooks, cutover MUST fail closed (503 service_hook_missing), never falsely report success!
    const noHookMigration = createMigration(context, {
      ...createGatewayMigrationOptions(baseGatewayDeps),
      catalog,
      config: configFeature,
      usage: usageFeature,
    });
    cleanupCallbacks.push(() => noHookMigration.close());
    await noHookMigration.ready();
    const noHookCut = await noHookMigration.cutoverService({
      service: 'session',
      phase: 'both',
      ownerConfirmed: true,
      caller: self,
    });
    expect(noHookCut.ok).toBe(false);
    expect(noHookCut.code).toBe('service_hook_missing');
    await noHookMigration.close();

    // B) With real reversible serviceHooks & onManualHostSwitchDisabled
    let verifiedDirectoryOffline = false;
    const gwOptions = createGatewayMigrationOptions({
      ...baseGatewayDeps,
      onManualHostSwitchDisabled: async () => {
        manualHostSwitchDisabled = true;
      },
      serviceHooks: {
        switchReadPath: async (_svc, target) => {
          activeReadTarget = target;
        },
        freezeLegacyIngress: async () => {
          activeWriteTarget = 'frozen';
        },
        restoreLegacyIngress: async () => {
          activeWriteTarget = 'legacy';
        },
        activateSwarmIngress: async () => {
          activeWriteTarget = 'swarm';
        },
        rollbackSwarmIngress: async () => {
          activeWriteTarget = 'frozen';
        },
      },
    });

    const migration = createMigration(context, {
      ...gwOptions,
      catalog,
      config: configFeature,
      usage: usageFeature,
      accounts: {
        status: async () => ({
          available: true,
          connected: true,
          self,
          devices: [{ deviceId: self.deviceId, name: 'GW Mac', online: true, services: ['catalog', 'session'] }],
        }),
      },
      listVerifiedDevices: async () => {
        if (verifiedDirectoryOffline) throw new Error('Verified device directory unavailable');
        return [{ deviceId: self.deviceId, name: 'GW Mac', instanceId: self.instanceId, online: true, pending: false }];
      },
    });
    cleanupCallbacks.push(() => migration.close());
    await migration.ready();

    // 1) Real inventory reads all 8 scopes including archived session from archivePage({ data, cursor })!
    const inv = await migration.runInventory();
    expect(inv.complete).toBe(true);
    expect(inv.countsByScope.instances).toBeGreaterThanOrEqual(1);
    expect(inv.countsByScope.tenants).toBe(1);
    expect(inv.countsByScope.sshHosts).toBe(1);
    expect(inv.countsByScope.pairings).toBe(3); // 1 pending + 1 paired phone + 1 desktop client
    expect(inv.countsByScope.projects).toBe(1);
    expect(inv.countsByScope.sessions).toBe(2); // 1 active + 1 archived from real archivePage shape!
    expect(inv.countsByScope.pendingTasks).toBe(1);
    expect(inv.countsByScope.pendingCommands).toBe(1);

    // 2) Baseline reads real eventBus cutpoint + real upstream session pages
    const baseline = await migration.runBaseline();
    expect(baseline.complete).toBe(true);
    expect(baseline.cutpoint?.eventSeq).toBe(10);
    expect(baseline.itemsVerified).toBe(1);

    // 3) Preflight blocks cutover while real MessageQueue has 1 queued item & ScheduledTasks has 1 running run
    const preBlocked = await migration.runPreflight({ service: 'session' });
    expect(preBlocked.ready).toBe(false);
    expect(preBlocked.blockers.some((b) => b.code === 'pending_commands_unresolved')).toBe(true);
    expect(preBlocked.blockers.some((b) => b.code === 'pending_tasks_unresolved')).toBe(true);

    mq.remove({
      requestID: 'req-mq-remove-1',
      queueItemID: admitted.queueItemID,
      expectedRevision: admitted.revision,
      expectedRowVersion: admitted.rowVersion,
    });
    taskRunning = false;
    expect((await migration.runPreflight({ service: 'session' })).ready).toBe(true);

    // 4) Cutover activates Swarm WITHOUT globally pausing MessageQueue or disabling question auto-delegation!
    const cut = await migration.cutoverService({
      service: 'session',
      phase: 'both',
      ownerConfirmed: true,
      caller: self,
      entryMode: 'self_hosted',
    });
    expect(cut.ok).toBe(true);
    expect(activeReadTarget).toBe('swarm');
    expect(activeWriteTarget).toBe('swarm');
    expect(mq.getAuthority().authority).toBe('active');
    expect(questionAutoEnabled).toBe(true);
    const savedAfterCut = await settings.read();
    const cutServices = (savedAfterCut.swarmCutover as { services?: { session?: { writePath?: string } } } | undefined)?.services;
    expect(cutServices?.session?.writePath).toBe('swarm');

    // 5) Rollback cleanly restores legacy path & fences stale Swarm generation!
    const prevGen = cut.state.confirmedGeneration;
    const rbRes = await migration.handle(
      new Request('http://localhost/api/yuri/swarm/migration/rollback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ service: 'session', ownerConfirmed: true, expectedGeneration: prevGen }),
      }),
      ownerCaller(self),
    );
    expect(rbRes.status).toBe(200);
    expect(activeReadTarget).toBe('legacy');
    expect(activeWriteTarget).toBe('legacy');
    expect((await migration.assertGenerationActive('session', prevGen)).ok).toBe(false);

    // Re-cutover so retirement prerequisite (at least one active Swarm service) is genuinely met
    const cut2 = await migration.cutoverService({
      service: 'session',
      phase: 'both',
      ownerConfirmed: true,
      caller: self,
      entryMode: 'self_hosted',
    });
    expect(cut2.ok).toBe(true);
    expect(cut2.state.confirmedGeneration).toBeGreaterThan(prevGen);

    // 6) When verified device directory is unavailable (offline), retire FAILS CLOSED with ZERO revocations!
    verifiedDirectoryOffline = true;
    const offlineRet = await migration.handle(
      new Request('http://localhost/api/yuri/swarm/migration/retire', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerConfirmed: true, entryModes: ['self_hosted', 'official'] }),
      }),
      ownerCaller(self),
    );
    expect(offlineRet.status).toBe(503);
    expect(isClientActive((await clients.get(redeemed.client.id))!)).toBe(true);
    expect(relayEnabled).toBe(true);

    // 7) Online retire cancels pending pairing, revokes ONLY legacy relay/pairing client (NOT managed SSH desktop!),
    //    disables legacy relay, invokes onManualHostSwitchDisabled, and leaves SSH/remoteHosts & MessageQueue intact!
    verifiedDirectoryOffline = false;
    const ret = await migration.retireLegacyNetwork({
      ownerConfirmed: true,
      caller: self,
      entryModes: ['self_hosted', 'official'],
    });
    expect(ret.ok).toBe(true);
    expect(ret.cancelledPairingIds).toContain(pPending.pairing.id);
    expect(ret.revokedClientIds).toEqual([redeemed.client.id]);
    expect(relayEnabled).toBe(false);
    expect(manualHostSwitchDisabled).toBe(true);
    expect(disconnectedClients).toEqual([redeemed.client.id]);
    expect(await pairing.listPending()).toHaveLength(0);
    expect(isClientActive((await clients.get(redeemed.client.id))!)).toBe(false);
    // Managed SSH / non-relay desktop client & local MessageQueue remain completely active!
    expect(isClientActive((await clients.get(managedSshDesktop.client.id))!)).toBe(true);
    expect(mq.getAuthority().authority).toBe('active');
    expect(questionAutoEnabled).toBe(true);

    const savedAfterRetire = await settings.read();
    expect(savedAfterRetire.swarmLegacyManualHostSwitchDisabled).toBe(true);
    expect((savedAfterRetire.privateRelay as Record<string, unknown>)?.enabled).toBe(false);
  });
});
