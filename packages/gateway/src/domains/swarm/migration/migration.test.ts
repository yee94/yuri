import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { createPairingStore, createRemoteClientStore, isClientActive } from '../../auth/client-auth.ts';
import type { Caller, Context, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import { createCatalog } from '../catalog/index.ts';
import { createConfig } from '../config/index.ts';
import { createUsage } from '../usage/index.ts';
import { createMigration, createMigrationScoped, SwarmMigration, SwarmMigrationLayer } from './index.ts';
import type { LegacyInventorySource, MigrationFeature } from './types.ts';

function makeIdentity(deviceId: string, instanceId: string, overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'issuer-s19',
    accountId: 'acct-s19',
    networkId: 'net-s19',
    appId: 'yuri',
    deviceId,
    instanceId,
    ...overrides,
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
      if (!m || !m.has(key)) return [];
      return [m.get(key) ?? null];
    },
    *scan(scope, prefix) {
      const m = scopes.get(scope);
      if (!m) return;
      for (const [k, v] of m.entries()) {
        if (!prefix || k.startsWith(prefix)) {
          yield [k, [v]] as [string, readonly (string | null)[]];
        }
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
      const prev = vectors.get(scope) ?? {};
      vectors.set(scope, { ...prev, local: seq });
      for (const listener of listeners) {
        listener(scope, keys);
      }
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

function createTestNetwork(self: Identity, initialOffers: Record<string, Offer[]> = {}): Network {
  const offersByService = new Map<string, Offer[]>(Object.entries(initialOffers));
  return {
    self,
    list(service) {
      return offersByService.get(service) ?? [];
    },
    publish() {
      return () => {};
    },
    async request() {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };
}

function ownerCaller(self: Identity): Caller {
  return { principal: self, signal: new AbortController().signal };
}

describe('swarm migration (S19)', () => {
  const cleanupDirs: string[] = [];
  const cleanupFeatures: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFeatures.length > 0) {
      const close = cleanupFeatures.pop();
      try {
        await close?.();
      } catch {
        // ignore cleanup errors
      }
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  async function makeDataDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-swarm-mig-'));
    cleanupDirs.push(dir);
    return dir;
  }

  describe('Slice 1: read-only inventory, per-source error isolation, retry, and durable restart recovery', () => {
    it('enumerates legacy scopes read-only, preserves prior snapshot on source error, retries failed source, and recovers progress after forced exit', async () => {
      const dataDir = await makeDataDir();
      const self = makeIdentity('dev-mac', 'inst-mac-1');
      const context: Context = {
        network: createTestNetwork(self),
        replica: createMemoryReplica(),
        dataDir,
      };

      let failSsh = false;
      const inventorySource: LegacyInventorySource = {
        runtimeVersion: '0.4.9',
        listInstances: async () => [{ instanceId: 'hub-old-1', hostId: 'self', kind: 'desktop', version: '0.4.9' }],
        listTenants: async () => [{ runtimeId: 'default', kind: 'opencode', directoryCount: 2 }],
        listSshHosts: async () => {
          if (failSsh) throw new Error('ssh config temporarily unreadable');
          return [{ hostId: 'ssh-devbox', label: 'DevBox', instanceId: 'inst-devbox-1' }];
        },
        listPairings: async () => [
          { pairingId: 'pair_1', clientId: 'cli_1', label: 'Old iPhone', usesRelay: true, active: true },
        ],
        listProjects: async () => [
          { legacyHubId: 'hub-old-1', legacyHostId: 'self', legacyProjectId: 'prj_a', name: 'OrderSvc', localDirectory: '/work/order' },
        ],
        listSessions: async () => [
          { legacyHubId: 'hub-old-1', legacyHostId: 'self', legacySessionId: 'ses_1', projectId: 'prj_a', title: 'Fix order' },
          { legacyHubId: 'hub-old-1', legacyHostId: 'self', legacySessionId: 'ses_2', projectId: 'prj_a', title: 'Add tests' },
        ],
        listPendingTasks: async () => [{ taskId: 'task_1', kind: 'scheduled', state: 'running' }],
        listPendingCommands: async () => [{ sid: 'ses_1', commandId: 'cmd_1', status: 'pending' }],
      };

      let nowMs = 1_770_000_000_000;
      const m1: MigrationFeature = createMigration(context, {
        inventorySource,
        now: () => nowMs,
      });
      cleanupFeatures.push(() => m1.close());
      await m1.ready();

      // 1) Initial full inventory via HTTP route
      const res1 = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/inventory', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        ownerCaller(self),
      );
      expect(res1.status).toBe(200);
      expect(res1.headers.get('cache-control')).toBe('private, no-store');
      const snap1 = await res1.json() as {
        readonly runtimeVersion: string;
        readonly digest: string;
        readonly countsByScope: Record<string, number>;
        readonly failedSources: readonly { scope: string; reason: string }[];
        readonly complete: boolean;
      };
      expect(snap1.runtimeVersion).toBe('0.4.9');
      expect(snap1.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(snap1.countsByScope).toEqual({
        instances: 1,
        tenants: 1,
        sshHosts: 1,
        pairings: 1,
        projects: 1,
        sessions: 2,
        pendingTasks: 1,
        pendingCommands: 1,
      });
      expect(snap1.failedSources).toEqual([]);
      expect(snap1.complete).toBe(true);

      // 2) Re-run when sshHosts fails: MUST NOT overwrite prior sshHosts count with 0!
      failSsh = true;
      nowMs += 1000;
      const snap2 = await m1.runInventory();
      expect(snap2.complete).toBe(false);
      expect(snap2.failedSources).toHaveLength(1);
      expect(snap2.failedSources[0]?.scope).toBe('sshHosts');
      expect(snap2.countsByScope.sshHosts).toBe(1);
      expect(snap2.countsByScope.sessions).toBe(2);

      // 3) Simulate forced exit & restart on same dataDir: persisted progress & failedSources survive!
      await m1.close();
      const m2 = createMigration(context, {
        inventorySource,
        now: () => nowMs + 2000,
      });
      cleanupFeatures.push(() => m2.close());
      await m2.ready();

      const statusRes = await m2.handle(
        new Request('http://localhost/api/yuri/swarm/migration/status', { method: 'GET' }),
        ownerCaller(self),
      );
      expect(statusRes.status).toBe(200);
      const status = await statusRes.json() as {
        readonly spaceId: string;
        readonly sourceInstance: string;
        readonly steps: Record<string, { status: string; cursor: string | null; generation: number }>;
        readonly inventory: { countsByScope: Record<string, number>; failedSources: readonly { scope: string }[] } | null;
        readonly dataRetention: { legacyDataDeleted: boolean; secretsDeleted: boolean };
      };
      expect(status.spaceId).toContain('acct-s19');
      expect(status.sourceInstance).toBe('inst-mac-1');
      expect(status.steps.inventory?.status).toBe('partial');
      expect(status.inventory?.countsByScope.sshHosts).toBe(1);
      expect(status.inventory?.failedSources).toHaveLength(1);
      expect(status.dataRetention).toEqual({ legacyDataDeleted: false, secretsDeleted: false });

      // 4) Independent retry of ONLY the failed source recovers to complete
      failSsh = false;
      const snap3 = await m2.runInventory({ scopes: ['sshHosts'] });
      expect(snap3.complete).toBe(true);
      expect(snap3.failedSources).toEqual([]);
      expect(snap3.countsByScope.sshHosts).toBe(1);
      expect(snap3.countsByScope.sessions).toBe(2);
    });
  });

  describe('Slice 2: Tandem binding verification, catalog migration reuse, deduplication, same-name dir separation, and frozen mismatch mappings', () => {
    it('verifies bindings via Tandem, deduplicates same verified resource across hubs, separates same-name dirs on distinct machines, and freezes mismatched instances without inheriting grants', async () => {
      const dataDir = await makeDataDir();
      const self = makeIdentity('dev-a', 'inst-a');
      const replica = createMemoryReplica();
      const network = createTestNetwork(self, {
        catalog: [
          {
            id: 'offer-b',
            service: 'catalog',
            instanceId: 'inst-b',
            deviceId: 'dev-b',
            revision: '1',
            expiresAt: Date.now() + 60_000,
            metadata: { gatewayId: 'gw-b', deviceName: 'Node B' },
          },
        ],
      });
      const context: Context = { network, replica, dataDir };

      const catalog = createCatalog(context, {
        gatewayId: 'gw-a',
        deviceName: 'Node A',
        publishServices: false,
        autoSyncOnStart: false,
      });
      cleanupFeatures.push(() => catalog.close());
      await catalog.ready();

      const inventorySource: LegacyInventorySource = {
        runtimeVersion: '0.4.9',
        listProjects: async () => [
          // Same project referenced via Hub-1 and Hub-2 pointing to the SAME verified local gateway gw-a
          {
            legacyHubId: 'hub-1',
            legacyHostId: 'host-local',
            legacyProjectId: 'prj-order-1',
            name: 'OrderSvc',
            localDirectory: '/work/app',
            nativeWorkspaceId: 'ws-order',
            gatewayId: 'gw-a',
            deviceId: 'dev-a',
            runtimeId: 'default',
          },
          {
            legacyHubId: 'hub-2',
            legacyHostId: 'host-remote-a',
            legacyProjectId: 'prj-order-alias',
            name: 'OrderSvc',
            localDirectory: '/work/app',
            nativeWorkspaceId: 'ws-order',
            gatewayId: 'gw-a',
            deviceId: 'dev-a',
            runtimeId: 'default',
          },
          // Same path '/work/app' on DIFFERENT verified machine Node B (gw-b / dev-b) -> MUST NOT merge!
          {
            legacyHubId: 'hub-1',
            legacyHostId: 'host-b',
            legacyProjectId: 'prj-b-app',
            name: 'OrderSvc',
            localDirectory: '/work/app',
            nativeWorkspaceId: 'ws-order',
            gatewayId: 'gw-b',
            deviceId: 'dev-b',
            runtimeId: 'default',
          },
          // Mismatched / untrusted instance claiming dev-rogue -> MUST be frozen, inherit NO grants!
          {
            legacyHubId: 'hub-1',
            legacyHostId: 'host-rogue',
            legacyProjectId: 'prj-rogue',
            name: 'RogueRepo',
            localDirectory: '/work/app',
            gatewayId: 'gw-rogue',
            deviceId: 'dev-rogue',
            runtimeId: 'default',
          },
        ],
        listSessions: async () => [
          {
            legacyHubId: 'hub-1',
            legacyHostId: 'host-local',
            legacySessionId: 'ses-1-hub1',
            nativeSessionId: 'native-ses-1',
            nativeWorkspaceId: 'ws-order',
            localDirectory: '/work/app',
            gatewayId: 'gw-a',
            deviceId: 'dev-a',
            runtimeId: 'default',
            title: 'Shared Session',
          },
          {
            legacyHubId: 'hub-2',
            legacyHostId: 'host-remote-a',
            legacySessionId: 'ses-1-hub2',
            nativeSessionId: 'native-ses-1',
            nativeWorkspaceId: 'ws-order',
            localDirectory: '/work/app',
            gatewayId: 'gw-a',
            deviceId: 'dev-a',
            runtimeId: 'default',
            title: 'Shared Session',
          },
        ],
      };

      const migration = createMigration(context, {
        catalog,
        inventorySource,
        gatewayId: 'gw-a',
        verifyInstanceBinding: async (candidate) => {
          if (candidate.deviceId === 'dev-a' && candidate.gatewayId === 'gw-a') {
            return { verified: true, deviceId: 'dev-a', gatewayId: 'gw-a', deviceName: 'Node A' };
          }
          if (candidate.deviceId === 'dev-b' && candidate.gatewayId === 'gw-b') {
            return { verified: true, deviceId: 'dev-b', gatewayId: 'gw-b', deviceName: 'Node B' };
          }
          return { verified: false, reason: 'instance_binding_mismatch' };
        },
      });
      cleanupFeatures.push(() => migration.close());
      await migration.ready();

      await migration.runInventory();
      const enrollRes = await migration.handle(
        new Request('http://localhost/api/yuri/swarm/migration/enroll', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        ownerCaller(self),
      );
      expect(enrollRes.status).toBe(200);
      const report = await enrollRes.json() as {
        readonly verifiedCount: number;
        readonly deduplicatedCount: number;
        readonly frozenCount: number;
        readonly mappings: readonly {
          legacyHostId: string;
          legacyResourceId: string;
          resourceKind: string;
          status: string;
          targetResourceId?: string;
          inheritedGrants: boolean;
          reason?: string;
        }[];
      };

      // 2 hub refs to gw-a project + 1 gw-b project + 2 hub refs to gw-a session = 5 verified mappings, 1 frozen (rogue)
      expect(report.verifiedCount).toBe(5);
      expect(report.deduplicatedCount).toBeGreaterThanOrEqual(2);
      expect(report.frozenCount).toBe(1);

      const rogue = report.mappings.find((m) => m.legacyResourceId === 'prj-rogue');
      expect(rogue?.status).toBe('frozen');
      expect(rogue?.inheritedGrants).toBe(false);
      expect(rogue?.reason).toBe('instance_binding_mismatch');

      // Verify real catalog actually received the migrated projects and separated Node A vs Node B!
      const pageRes = await catalog.handle(
        new Request('http://yuri.internal/api/yuri/swarm/catalog/page', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ collection: 'projects', limit: 50 }),
        }),
        ownerCaller(self),
      );
      const pageJson = (await pageRes.json()) as {
        data: { items: readonly { projectId: string; locations: readonly { instance: { deviceId: string; gatewayId: string } }[] }[] };
      };
      const verifiedProjects = pageJson.data.items.filter(
        (p) => !p.locations.some((l) => l.instance.gatewayId.startsWith('unverified:')),
      );
      // Node A '/work/app' and Node B '/work/app' MUST remain two distinct projects, while hub-1 & hub-2 for Node A deduplicated to ONE!
      expect(verifiedProjects).toHaveLength(2);
      const aProj = verifiedProjects.find((p) => p.locations.some((l) => l.instance.gatewayId === 'gw-a'));
      const bProj = verifiedProjects.find((p) => p.locations.some((l) => l.instance.gatewayId === 'gw-b'));
      expect(aProj?.projectId).not.toBe(bProj?.projectId);

      // Verify sessions deduplicated into ONE session in catalog
      const sesPageRes = await catalog.handle(
        new Request('http://yuri.internal/api/yuri/swarm/catalog/page', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ collection: 'sessions', limit: 50 }),
        }),
        ownerCaller(self),
      );
      const sesJson = (await sesPageRes.json()) as { data: { items: readonly { sid: string; title: string }[] } };
      expect(sesJson.data.items).toHaveLength(1);
      expect(sesJson.data.items[0]?.title).toBe('Shared Session');

      // Re-open after forced exit: GET /mappings still lists verified & frozen mappings durably
      await migration.close();
      const reopened = createMigration(context, { catalog, inventorySource, gatewayId: 'gw-a' });
      cleanupFeatures.push(() => reopened.close());
      await reopened.ready();
      const listRes = await reopened.handle(
        new Request('http://localhost/api/yuri/swarm/migration/mappings?status=frozen', { method: 'GET' }),
        ownerCaller(self),
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { mappings: readonly { legacyResourceId: string; status: string }[] };
      expect(listJson.mappings).toHaveLength(1);
      expect(listJson.mappings[0]?.legacyResourceId).toBe('prj-rogue');
    });
  });

  describe('Slice 3: baseline cutpoint, resumable pagination reconciliation (>20 sessions), missing page preservation, and explicit content selection checklist', () => {
    it('resumes pagination verification across forced exit (>20 root sessions), detects mismatches/missing pages without deleting catalog entries, and replicates only user-selected content', async () => {
      const dataDir = await makeDataDir();
      const self = makeIdentity('dev-a', 'inst-a');
      const replica = createMemoryReplica();
      const context: Context = {
        network: createTestNetwork(self),
        replica,
        dataDir,
      };

      // Build 25 real root sessions (spanning 3 pages of 10)
      const allSessions = Array.from({ length: 25 }, (_, i) => {
        const idx = i + 1;
        const ts = 1_770_000_000_000 + (25 - i) * 1000;
        return {
          id: `native-ses-${idx}`,
          directory: '/work/orders',
          projectID: 'ws-orders',
          title: `Session #${idx}`,
          time: {
            created: ts,
            updated: ts,
            archived: idx === 24 ? ts + 10 : 0,
          },
          contentRevision: idx,
        };
      });

      const catalog = createCatalog(context, {
        gatewayId: 'gw-a',
        deviceName: 'Node A',
        publishServices: false,
        autoSyncOnStart: false,
        listLocalProjects: async () => [{ id: 'prj-orders', path: '/work/orders', label: 'Orders' }],
        sessionSource: {
          listSessionsPage: async ({ cursor, limit = 100 }) => {
            const offset = cursor ? Number(cursor) : 0;
            const slice = allSessions.slice(offset, offset + limit);
            const nextOffset = offset + slice.length;
            return {
              items: slice,
              nextCursor: nextOffset < allSessions.length ? String(nextOffset) : null,
            };
          },
        },
      });
      cleanupFeatures.push(() => catalog.close());
      await catalog.ready();

      const legacyPageCalls: Array<string | null> = [];
      let failAtCursor: string | null = '10'; // Fail on page 2 first time to simulate crash / missing page!
      const replicatedSessionIds: string[] = [];

      const makeMigration = () =>
        createMigration(context, {
          catalog,
          gatewayId: 'gw-a',
          legacyPages: {
            captureCutpoint: async () => ({ eventSeq: 42, capturedAt: 1_770_000_050_000 }),
            catchUpEvents: async (afterSeq) => {
              if (afterSeq < 42) return [];
              return [
                {
                  seq: 43,
                  type: 'session.renamed',
                  timestamp: 1_770_000_060_000,
                  sessionId: 'native-ses-1',
                  directory: '/work/orders',
                  properties: { title: 'Session #1 (Updated)' },
                },
              ];
            },
            listPage: async ({ cursor, limit }) => {
              legacyPageCalls.push(cursor);
              if (failAtCursor !== null && cursor === failAtCursor) {
                throw new Error('legacy page 2 timeout');
              }
              const offset = cursor ? Number(cursor) : 0;
              const slice = allSessions.slice(offset, offset + limit).map((s, idx) => ({
                nativeSessionId: s.id,
                title: s.id === 'native-ses-1' ? 'Session #1 (Updated)' : s.title,
                archivedAt: s.time.archived,
                activityUpdatedAt: s.time.updated,
                readWatermark: 0,
                manualUnread: false,
                contentRevision: s.id === 'native-ses-5' ? s.contentRevision + 99 : s.contentRevision,
                sortOrder: offset + idx,
              }));
              const nextOffset = offset + slice.length;
              return {
                items: slice,
                nextCursor: nextOffset < allSessions.length ? String(nextOffset) : null,
              };
            },
          },
          replicateSelectedContent: async (item) => {
            replicatedSessionIds.push(item.itemId);
            return { copied: true, bytes: 1024 };
          },
        });

      const m1 = makeMigration();
      cleanupFeatures.push(() => m1.close());
      await m1.ready();

      // Run 1: Page 1 succeeds (10 items), Page 2 fails -> partial, cursor persisted at '10', catalog untouched!
      const b1Res = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/baseline', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pageLimit: 10 }),
        }),
        ownerCaller(self),
      );
      expect(b1Res.status).toBe(200);
      const b1 = await b1Res.json() as {
        readonly complete: boolean;
        readonly primaryCommandWriter: string;
        readonly cutpoint: { eventSeq: number; capturedAt: number } | null;
        readonly pagesVerified: number;
        readonly itemsVerified: number;
        readonly nextCursor: string | null;
        readonly missingPages: readonly { cursor: string | null; reason: string }[];
        readonly mismatches: readonly { nativeSessionId: string; field: string }[];
        readonly copiedContentCount: number;
      };
      expect(b1.complete).toBe(false);
      expect(b1.primaryCommandWriter).toBe('legacy');
      expect(b1.cutpoint?.eventSeq).toBe(42);
      expect(b1.pagesVerified).toBe(1);
      expect(b1.itemsVerified).toBe(10);
      expect(b1.nextCursor).toBe('10');
      expect(b1.missingPages).toHaveLength(1);
      expect(b1.missingPages[0]?.cursor).toBe('10');
      expect(b1.mismatches.some((m) => m.nativeSessionId === 'native-ses-5' && m.field === 'contentRevision')).toBe(true);
      // Zero transcript bodies copied automatically!
      expect(b1.copiedContentCount).toBe(0);
      expect(replicatedSessionIds).toEqual([]);

      // Simulate forced exit & restart! Resume from cursor '10' without re-reading page 1!
      await m1.close();
      failAtCursor = null;
      const m2 = makeMigration();
      cleanupFeatures.push(() => m2.close());
      await m2.ready();

      const b2 = await m2.runBaseline({ pageLimit: 10, resume: true });
      expect(b2.complete).toBe(true);
      expect(b2.pagesVerified).toBe(3);
      expect(b2.itemsVerified).toBe(25);
      expect(b2.nextCursor).toBeNull();
      expect(b2.missingPages).toEqual([]);
      // Page 1 (cursor=null) was only fetched once! Resumed directly at '10', then '20'.
      expect(legacyPageCalls).toEqual([null, '10', '10', '20']);

      // Explicit content selection checklist: select ses-1, exclude ses-2, leave ses-3..25 unselected
      const clRes = await m2.handle(
        new Request('http://localhost/api/yuri/swarm/migration/checklist', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            selections: [
              { itemId: 'native-ses-1', category: 'session_content', selected: true, reason: 'Offline travel reference' },
              { itemId: 'native-ses-2', category: 'session_content', selected: false, excluded: true, reason: 'Keep source-only' },
            ],
            applySelectedContent: true,
          }),
        }),
        ownerCaller(self),
      );
      expect(clRes.status).toBe(200);
      const clJson = await clRes.json() as {
        readonly checklist: readonly { itemId: string; selected: boolean; excluded: boolean; status: string }[];
        readonly appliedCount: number;
      };
      expect(clJson.appliedCount).toBe(1);
      expect(replicatedSessionIds).toEqual(['native-ses-1']);
      expect(clJson.checklist.find((c) => c.itemId === 'native-ses-1')?.status).toBe('applied');
      expect(clJson.checklist.find((c) => c.itemId === 'native-ses-2')?.excluded).toBe(true);
    });
  });

  describe('Slice 4: idempotent config/knowledge/usage import, native file isolation, forgotten barrier, cancellation, and crash re-entry', () => {
    it('previews and selectively imports native opencode.jsonc into yuri.jsonc without touching native files, records watermarks/forgotten barriers before knowledge/usage import, deduplicates operationId across restart, and supports cancellation', async () => {
      const dataDir = await makeDataDir();
      const nativeDir = path.join(dataDir, 'native-opencode');
      await fs.mkdir(nativeDir, { recursive: true });
      const nativeConfigPath = path.join(nativeDir, 'opencode.jsonc');
      const originalNativeText = `// User native OpenCode config — MUST stay untouched\n{\n  "provider": {\n    "work": { "baseURL": "http://127.0.0.1:3425", "apiKey": "sk-native-secret-do-not-sync" }\n  },\n  "plugin": ["@example/tools@1.0.0"]\n}\n`;
      await fs.writeFile(nativeConfigPath, originalNativeText, 'utf8');

      const self = makeIdentity('dev-a', 'inst-a');
      const replica = createMemoryReplica();
      const context: Context = {
        network: createTestNetwork(self),
        replica,
        dataDir,
      };

      const config = createConfig(context, {
        configPath: path.join(dataDir, 'yuri.jsonc'),
        watchFile: false,
        nativeConfigLocations: () => ({
          configDir: nativeDir,
          customPath: null,
        }),
      });
      cleanupFeatures.push(() => config.close());

      const usage = await createUsage(context, { mode: 'full' });
      cleanupFeatures.push(() => usage.close());

      const importedKnowledgeIds: string[] = [];
      let allowKnowledgeToFinish: (() => void) | null = null;
      const knowledgeStarted = new Promise<void>((resolve) => {
        allowKnowledgeToFinish = resolve;
      });

      const makeMigration = () =>
        createMigration(context, {
          config,
          usage,
          importKnowledge: async (req) => {
            if (req.operationId === 'op-know-cancel') {
              allowKnowledgeToFinish?.();
              await new Promise<void>((resolve) => {
                if (req.signal.aborted) {
                  resolve();
                  return;
                }
                req.signal.addEventListener('abort', () => resolve(), { once: true });
              });
              if (req.signal.aborted) {
                throw new Error('aborted');
              }
            }
            for (const item of req.items ?? []) {
              importedKnowledgeIds.push(item.id);
            }
            return {
              importedCount: req.items?.length ?? 0,
              skippedForgottenCount: 0,
              conflictCount: 0,
            };
          },
        });

      const m1 = makeMigration();
      cleanupFeatures.push(() => m1.close());
      await m1.ready();

      // 1) Read-only preview of native opencode.jsonc
      const prevRes = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/import/preview', { method: 'GET' }),
        ownerCaller(self),
      );
      expect(prevRes.status).toBe(200);
      const preview = (await prevRes.json()) as {
        readonly config: { readonly readonly: boolean; readonly items: readonly { id: string; strippedSecretFields: readonly string[] }[] } | null;
      };
      expect(preview.config?.readonly).toBe(true);
      const providerItem = preview.config?.items.find((i) => i.id === 'native:provider:work');
      expect(providerItem).toBeDefined();
      expect(providerItem?.strippedSecretFields).toContain('apiKey');

      // 2) Apply selected config item with operationId -> writes yuri.jsonc, native opencode.jsonc untouched!
      const cfgImpRes = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            category: 'config',
            operationId: 'op-cfg-1',
            itemIds: ['native:provider:work'],
          }),
        }),
        ownerCaller(self),
      );
      expect(cfgImpRes.status).toBe(200);
      const cfgImp = (await cfgImpRes.json()) as { ok: boolean; deduplicated: boolean; status: string };
      expect(cfgImp.ok).toBe(true);
      expect(cfgImp.deduplicated).toBe(false);
      expect(config.getProvider('work')?.baseURL).toBe('http://127.0.0.1:3425');
      // Native file bytes MUST remain 100% identical!
      expect(await fs.readFile(nativeConfigPath, 'utf8')).toBe(originalNativeText);

      // 3) Knowledge import: record watermark, source, and forgotten barrier FIRST -> forgotten item blocked!
      const knowRes = await m1.runImport({
        category: 'knowledge',
        operationId: 'op-know-1',
        sourceId: 'runmark:local',
        watermark: { lastSeq: 120, capturedAt: 1_770_000_000_000 },
        forgottenIds: ['mem-forgotten-1'],
        knowledgeItems: [
          { id: 'mem-forgotten-1', body: 'Should NEVER resurrect' },
          { id: 'mem-valid-1', body: 'Valid team decision' },
        ],
      });
      expect(knowRes.ok).toBe(true);
      expect(knowRes.skippedForgottenCount).toBe(1);
      expect(importedKnowledgeIds).toEqual(['mem-valid-1']);

      // 4) Usage import: record cutoverTs watermark & sourceId -> single-importer dedupe, zero double counting!
      const usageRes1 = await m1.runImport({
        category: 'usage',
        operationId: 'op-usage-1',
        sourceId: 'legacy:opencode-1',
        cutoverTs: 1_770_000_100_000,
        usageRecords: [
          {
            recordId: 'rec-1',
            sid: 'ses-1',
            turnId: 'turn-1',
            provider: 'work',
            model: 'gpt-5',
            observedAt: 1_770_000_050_000,
            costUsd: 0.42,
            tokens: { input: 1000, output: 500 },
          },
        ],
      });
      expect(usageRes1.ok).toBe(true);
      expect(usageRes1.deduplicated).toBe(false);
      const sum1 = await usage.getSummary();
      expect(sum1.totals.costUsd).toBe(0.42);

      // 5) Cancellation of an in-flight import operation
      const inflight = m1.runImport({
        category: 'knowledge',
        operationId: 'op-know-cancel',
        sourceId: 'runmark:slow',
        knowledgeItems: [{ id: 'mem-should-not-import', body: 'Cancelled' }],
      });
      await knowledgeStarted;
      const cancelRes = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/import/cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operationId: 'op-know-cancel' }),
        }),
        ownerCaller(self),
      );
      expect(cancelRes.status).toBe(200);
      const cancelledOutcome = await inflight;
      expect(cancelledOutcome.status).toBe('cancelled');
      expect(importedKnowledgeIds).not.toContain('mem-should-not-import');

      // 6) Forced exit & restart -> replaying same operationIds deduplicates durably with ZERO double counting!
      await m1.close();
      const m2 = makeMigration();
      cleanupFeatures.push(() => m2.close());
      await m2.ready();

      const usageReplay = await m2.runImport({
        category: 'usage',
        operationId: 'op-usage-1',
        sourceId: 'legacy:opencode-1',
        cutoverTs: 1_770_000_100_000,
        usageRecords: [
          {
            recordId: 'rec-1',
            sid: 'ses-1',
            turnId: 'turn-1',
            provider: 'work',
            model: 'gpt-5',
            observedAt: 1_770_000_050_000,
            costUsd: 0.42,
            tokens: { input: 1000, output: 500 },
          },
        ],
      });
      expect(usageReplay.ok).toBe(true);
      expect(usageReplay.deduplicated).toBe(true);
      const sum2 = await usage.getSummary();
      expect(sum2.totals.costUsd).toBe(0.42);

      // Even a NEW operationId trying to re-import a previously recorded forgotten item is blocked by durable barrier!
      const knowReattempt = await m2.runImport({
        category: 'knowledge',
        operationId: 'op-know-2',
        sourceId: 'runmark:local',
        knowledgeItems: [{ id: 'mem-forgotten-1', body: 'Attempted resurrection' }],
      });
      expect(knowReattempt.skippedForgottenCount).toBe(1);
      expect(importedKnowledgeIds).toEqual(['mem-valid-1']);
    });
  });

  describe('Slice 5: pending command/task guard, preflight checks, owner-explicit cutover, single-writer freeze->reconcile->generation->activate, and crash recovery', () => {
    it('blocks non-owner and unconfirmed cutover, blocks on pending commands/tasks until reconciled, enforces single-writer crash recovery between freeze and activate, and rejects stale generations', async () => {
      const dataDir = await makeDataDir();
      const self = makeIdentity('dev-a', 'inst-a');
      const peer = makeIdentity('dev-b', 'inst-b');
      const replica = createMemoryReplica();
      const context: Context = {
        network: createTestNetwork(self),
        replica,
        dataDir,
      };

      let pendingCommands: Array<{ sid: string; commandId: string; status: 'pending' | 'completed' | 'unknown' }> = [
        { sid: 'ses-1', commandId: 'cmd-inflight-1', status: 'unknown' },
      ];
      let pendingTasks: Array<{ taskId: string; state: 'running' | 'completed' }> = [
        { taskId: 'task-inflight-1', state: 'running' },
      ];

      const events: string[] = [];
      let failFirstActivate = true;
      let activeWriters = 0;

      const makeMigration = () =>
        createMigration(context, {
          pendingGuard: {
            inspectLegacyCommands: async () => pendingCommands,
            inspectPendingTasks: async () => pendingTasks,
          },
          serviceHooks: {
            switchReadPath: async (service, target) => {
              events.push(`read:${service}:${target}`);
            },
            freezeLegacyIngress: async (service) => {
              events.push(`freeze:${service}`);
              // Legacy writer stopped before Swarm writer can start
              activeWriters = 0;
            },
            activateSwarmIngress: async (service, generation) => {
              events.push(`activate:${service}:g${generation}`);
              if (failFirstActivate) {
                failFirstActivate = false;
                throw new Error('simulated crash between freeze and activate');
              }
              activeWriters += 1;
              expect(activeWriters).toBe(1);
            },
          },
        });

      const m1 = makeMigration();
      cleanupFeatures.push(() => m1.close());
      await m1.ready();

      // 1) Non-owner caller is rejected (403 local_owner_required)
      const nonOwnerRes = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/cutover', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ service: 'session', phase: 'both', ownerConfirmed: true }),
        }),
        { principal: peer, signal: new AbortController().signal },
      );
      expect(nonOwnerRes.status).toBe(403);

      // 2) Missing explicit ownerConfirmed is rejected (400 owner_confirmation_required)
      const unconfirmedRes = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/cutover', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ service: 'session', phase: 'both' }),
        }),
        ownerCaller(self),
      );
      expect(unconfirmedRes.status).toBe(400);

      // 3) Preflight detects pending unknown command + running task -> blocks write cutover (409)
      const preRes1 = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/preflight?service=session', { method: 'GET' }),
        ownerCaller(self),
      );
      expect(preRes1.status).toBe(200);
      const pre1 = (await preRes1.json()) as {
        readonly ready: boolean;
        readonly blockers: readonly { code: string }[];
        readonly pendingCommands: readonly unknown[];
        readonly pendingTasks: readonly unknown[];
      };
      expect(pre1.ready).toBe(false);
      expect(pre1.blockers.some((b) => b.code === 'pending_commands_unresolved')).toBe(true);
      expect(pre1.blockers.some((b) => b.code === 'pending_tasks_unresolved')).toBe(true);

      const blockedRes = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/cutover', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ service: 'session', phase: 'both', ownerConfirmed: true }),
        }),
        ownerCaller(self),
      );
      expect(blockedRes.status).toBe(409);
      expect(events).toEqual([]);

      // 4) Reconcile pending commands & finish pending tasks -> preflight now ready!
      pendingCommands = [{ sid: 'ses-1', commandId: 'cmd-inflight-1', status: 'completed' }];
      pendingTasks = [{ taskId: 'task-inflight-1', state: 'completed' }];
      const pre2 = await m1.runPreflight({ service: 'session' });
      expect(pre2.ready).toBe(true);

      // 5) Read-only phase switch succeeds independently while write path stays on legacy
      const readCut = await m1.cutoverService({
        service: 'session',
        phase: 'read',
        ownerConfirmed: true,
        caller: self,
      });
      expect(readCut.ok).toBe(true);
      expect(readCut.state.readPath).toBe('swarm');
      expect(readCut.state.writePath).toBe('legacy');

      // 6) Write cutover freezes legacy, bumps generation, then crashes during activate!
      const crashCut = await m1.cutoverService({
        service: 'session',
        phase: 'write',
        ownerConfirmed: true,
        caller: self,
      });
      expect(crashCut.ok).toBe(false);
      expect(crashCut.state.writePath).toBe('frozen');
      const crashedGen = crashCut.state.confirmedGeneration;
      expect(crashedGen).toBeGreaterThanOrEqual(1);

      // Simulate forced exit & restart!
      await m1.close();
      const m2 = makeMigration();
      cleanupFeatures.push(() => m2.close());
      await m2.ready();

      // Resuming cutover sees persisted 'frozen' state and finishes activation at confirmedGeneration without re-enabling legacy!
      const recoveredRes = await m2.handle(
        new Request('http://localhost/api/yuri/swarm/migration/cutover', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            service: 'session',
            phase: 'write',
            ownerConfirmed: true,
            expectedGeneration: crashedGen,
          }),
        }),
        ownerCaller(self),
      );
      expect(recoveredRes.status).toBe(200);
      const recovered = (await recoveredRes.json()) as {
        readonly ok: boolean;
        readonly state: { readPath: string; writePath: string; confirmedGeneration: number };
      };
      expect(recovered.ok).toBe(true);
      expect(recovered.state.writePath).toBe('swarm');
      expect(recovered.state.confirmedGeneration).toBe(crashedGen);
      expect(activeWriters).toBe(1);

      // 7) Stale generation write check is strictly rejected!
      const staleCheck = await m2.assertGenerationActive('session', crashedGen - 1);
      expect(staleCheck.ok).toBe(false);
      expect(staleCheck.code).toBe('stale_generation');
      const activeCheck = await m2.assertGenerationActive('session', crashedGen);
      expect(activeCheck.ok).toBe(true);
    });
  });

  describe('Slice 6: legacy network retirement, pairing/relay deactivation, official vs self-hosted entry checks, unupgraded device isolation, non-deletion of old data/secrets, and Effect v4 layer', () => {
    it('retires legacy pairings/relay/manual-host-switch with real auth stores, verifies official & self-hosted entries, isolates unupgraded devices, blocks revoked auth reactivation, preserves old data/secrets, and runs via Effect v4 layer', async () => {
      const dataDir = await makeDataDir();
      const self = makeIdentity('dev-a', 'inst-a');
      const context: Context = {
        network: createTestNetwork(self),
        replica: createMemoryReplica(),
        dataDir,
      };

      // Real legacy auth stores + real legacy files on disk (transcript + secret key)
      const clientsFile = path.join(dataDir, 'remote-clients.json');
      const pairingsFile = path.join(dataDir, 'pairings.json');
      const transcriptFile = path.join(dataDir, 'legacy-transcript.json');
      const secretKeyFile = path.join(dataDir, 'relay-identity.key');
      await fs.writeFile(transcriptFile, JSON.stringify({ messages: ['precious history'] }), 'utf8');
      await fs.writeFile(secretKeyFile, 'PRIVATE-KEY-DO-NOT-DELETE', 'utf8');

      const clientStore = createRemoteClientStore(clientsFile);
      const pairingStore = createPairingStore(pairingsFile, clientStore);

      // Create 1 active legacy relay paired client (unupgraded iPhone) + 1 pending pairing
      const pending = await pairingStore.create({ label: 'Pending iPad', usesRelay: true });
      const redeemed = await pairingStore.create({ label: 'Old iPhone', usesRelay: true });
      const redeemedResult = await pairingStore.redeem({
        pairingId: redeemed.pairing.id,
        secret: redeemed.pairing.secret,
        clientKind: 'mobile',
        deviceName: 'Old iPhone',
        viaRelay: true,
      });
      const oldClientId = redeemedResult.client.id;
      const pendingPairingId = pending.pairing.id;

      let legacyRelayDisabled = false;
      let manualHostSwitchDisabled = false;
      const verifiedEntries: string[] = [];

      const makeMigration = () =>
        createMigration(context, {
          listVerifiedDevices: async () => [
            { deviceId: 'dev-a', name: 'Node A', instanceId: 'inst-a', online: true, pending: false },
          ],
          serviceHooks: {
            switchReadPath: async () => {},
            freezeLegacyIngress: async () => {},
            activateSwarmIngress: async () => {},
            verifySwarmEntry: async (entryMode) => {
              verifiedEntries.push(entryMode);
              return { ok: true };
            },
          },
          legacyNetworkControl: {
            listLegacyPairings: async () => {
              const pend = await pairingStore.listPending();
              const cls = await clientStore.list();
              return [
                ...pend.map((p) => ({ pairingId: p.id, label: p.label, usesRelay: p.usesRelay, active: true })),
                ...cls.map((c) => ({
                  clientId: c.id,
                  pairingId: c.pairingId ?? undefined,
                  label: c.label,
                  deviceName: c.deviceName ?? undefined,
                  usesRelay: c.usesRelay,
                  active: isClientActive(c),
                  authMethod: c.authMethod ?? undefined,
                })),
              ];
            },
            cancelPendingPairings: async () => {
              const pend = await pairingStore.listPending();
              const cancelledIds: string[] = [];
              for (const p of pend) {
                const res = await pairingStore.cancel(p.id);
                if (res.cancelled) cancelledIds.push(p.id);
              }
              return { cancelledIds };
            },
            revokeLegacyClients: async () => {
              const cls = await clientStore.list();
              const revokedIds: string[] = [];
              for (const c of cls) {
                if (isClientActive(c) && (c.usesRelay || c.authMethod === 'pairing')) {
                  const res = await clientStore.revoke(c.id);
                  if (res.revoked) revokedIds.push(c.id);
                }
              }
              return { revokedIds };
            },
            disableLegacyRelay: async () => {
              legacyRelayDisabled = true;
              return { disabled: true, preservePush: true };
            },
            disableManualHostSwitch: async () => {
              manualHostSwitchDisabled = true;
              return { disabled: true };
            },
          },
        });

      const m1 = makeMigration();
      cleanupFeatures.push(() => m1.close());
      await m1.ready();

      // Cutover 'catalog' and 'session' first (both official and self_hosted entries verified!)
      await m1.cutoverService({ service: 'catalog', phase: 'both', ownerConfirmed: true, caller: self, entryMode: 'self_hosted' });
      await m1.cutoverService({ service: 'session', phase: 'both', ownerConfirmed: true, caller: self, entryMode: 'official' });

      // Retire requires explicit ownerConfirmed
      const unconfirmedRetire = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/retire', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ entryModes: ['self_hosted', 'official'] }),
        }),
        ownerCaller(self),
      );
      expect(unconfirmedRetire.status).toBe(400);

      // Owner-explicit retire across both self_hosted and official entry verification
      const retireRes = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/retire', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ownerConfirmed: true,
            entryModes: ['self_hosted', 'official'],
          }),
        }),
        ownerCaller(self),
      );
      expect(retireRes.status).toBe(200);
      const retired = (await retireRes.json()) as {
        readonly ok: boolean;
        readonly cancelledPairingIds: readonly string[];
        readonly revokedClientIds: readonly string[];
        readonly legacyRelayDisabled: boolean;
        readonly manualHostSwitchDisabled: boolean;
        readonly preservePush: boolean;
        readonly preserveBackups: boolean;
        readonly verifiedEntryModes: readonly string[];
        readonly unupgradedDevices: readonly { id: string; status: string; authorized: boolean }[];
        readonly dataRetention: { legacyDataDeleted: boolean; secretsDeleted: boolean };
      };
      expect(retired.ok).toBe(true);
      expect(retired.cancelledPairingIds).toContain(pendingPairingId);
      expect(retired.revokedClientIds).toContain(oldClientId);
      expect(retired.legacyRelayDisabled).toBe(true);
      expect(retired.manualHostSwitchDisabled).toBe(true);
      expect(retired.preservePush).toBe(true);
      expect(retired.preserveBackups).toBe(true);
      expect(retired.verifiedEntryModes).toEqual(['self_hosted', 'official']);
      expect(verifiedEntries).toEqual(['self_hosted', 'official']);
      expect(legacyRelayDisabled).toBe(true);
      expect(manualHostSwitchDisabled).toBe(true);
      expect(retired.dataRetention).toEqual({ legacyDataDeleted: false, secretsDeleted: false });

      // Old iPhone was NOT in Tandem verified devices -> MUST be marked upgrade_required & authorized: false!
      expect(retired.unupgradedDevices.some((d) => d.id === oldClientId && d.status === 'upgrade_required' && d.authorized === false)).toBe(true);

      // Verify real PairingStore and RemoteClientStore actually cancelled/revoked them!
      expect(await pairingStore.listPending()).toHaveLength(0);
      const storedClient = await clientStore.get(oldClientId);
      expect(storedClient?.revokedAt).toBeTruthy();

      // Verify original transcript & secret key files were NEVER deleted!
      expect(await fs.readFile(transcriptFile, 'utf8')).toContain('precious history');
      expect(await fs.readFile(secretKeyFile, 'utf8')).toBe('PRIVATE-KEY-DO-NOT-DELETE');

      // Attempting cleanup/deletion of old data or keys is strictly forbidden (403)
      const cleanupRes = await m1.handle(
        new Request('http://localhost/api/yuri/swarm/migration/cleanup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targets: ['transcripts', 'secrets'], ownerConfirmed: true }),
        }),
        ownerCaller(self),
      );
      expect(cleanupRes.status).toBe(403);
      expect(await fs.readFile(secretKeyFile, 'utf8')).toBe('PRIVATE-KEY-DO-NOT-DELETE');

      // Forced exit & restart -> revoked legacy auth CANNOT be reactivated, and sanitized export works!
      await m1.close();
      const m2 = makeMigration();
      cleanupFeatures.push(() => m2.close());
      await m2.ready();

      const reactivateRes = await m2.handle(
        new Request('http://localhost/api/yuri/swarm/migration/verify-legacy-auth', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: oldClientId }),
        }),
        ownerCaller(self),
      );
      expect(reactivateRes.status).toBe(403);
      const reactivateJson = (await reactivateRes.json()) as { allowed: boolean; code: string };
      expect(reactivateJson.allowed).toBe(false);
      expect(reactivateJson.code).toBe('revoked_legacy_auth_blocked');

      // Unupgraded unknown legacy device is NEVER misclassified as authorized
      const unupgradedRes = await m2.handle(
        new Request('http://localhost/api/yuri/swarm/migration/verify-legacy-auth', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId: 'dev-unupgraded-old' }),
        }),
        ownerCaller(self),
      );
      expect(unupgradedRes.status).toBe(403);
      const unupgradedJson = (await unupgradedRes.json()) as { allowed: boolean; code: string };
      expect(unupgradedJson.allowed).toBe(false);
      expect(unupgradedJson.code).toBe('upgrade_required');

      // Sanitized export includes cutover + retired audit and zero raw secret strings
      const exportRes = await m2.handle(
        new Request('http://localhost/api/yuri/swarm/migration/export', { method: 'GET' }),
        ownerCaller(self),
      );
      expect(exportRes.status).toBe(200);
      const exportText = await exportRes.text();
      expect(exportText).not.toContain('PRIVATE-KEY-DO-NOT-DELETE');
      const exportObj = JSON.parse(exportText) as {
        readonly spaceId: string;
        readonly cutoverStates: readonly { service: string; writePath: string }[];
        readonly retiredAuthCount: number;
      };
      expect(exportObj.cutoverStates.some((s) => s.service === 'session' && s.writePath === 'swarm')).toBe(true);
      expect(exportObj.retiredAuthCount).toBeGreaterThanOrEqual(2);

      // Effect v4 Service / Layer / Scoped lifecycle works cleanly
      await m2.close();
      const layerResult = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const svc = yield* SwarmMigration;
            return yield* Effect.promise(() => svc.getStatus());
          }).pipe(Effect.provide(SwarmMigrationLayer(context, {}))),
        ),
      );
      expect(layerResult.spaceId).toBe(m2.spaceId);

      const scopedStatus = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const svc = yield* createMigrationScoped(context, {});
            return yield* Effect.promise(() => svc.getStatus());
          }),
        ),
      );
      expect(scopedStatus.dataRetention).toEqual({ legacyDataDeleted: false, secretsDeleted: false });
    });

    it('rejects identity spoofing in request body and completes full S19 six-step upgrade with forced exit after every single step', async () => {
      const dataDir = await makeDataDir();
      const self = makeIdentity('dev-s19', 'inst-s19');
      const replica = createMemoryReplica();
      const context: Context = {
        network: createTestNetwork(self),
        replica,
        dataDir,
      };

      const nativeDir = path.join(dataDir, 'native-s19');
      await fs.mkdir(nativeDir, { recursive: true });
      await fs.writeFile(
        path.join(nativeDir, 'opencode.jsonc'),
        JSON.stringify({ provider: { local: { baseURL: 'http://127.0.0.1:3425' } } }),
        'utf8',
      );

      const catalog = createCatalog(context, {
        gatewayId: 'gw-s19',
        deviceName: 'Mac S19',
        publishServices: false,
        autoSyncOnStart: false,
        listLocalProjects: async () => [{ id: 'prj-1', path: '/work/s19', label: 'S19' }],
        sessionSource: {
          listSessionsPage: async () => ({
            items: [
              { id: 's19-ses-1', directory: '/work/s19', projectID: 'ws-s19', title: 'S19 Root', time: { created: 1000, updated: 2000 } },
            ],
            nextCursor: null,
          }),
        },
      });
      cleanupFeatures.push(() => catalog.close());
      await catalog.ready();

      const config = createConfig(context, {
        configPath: path.join(dataDir, 'yuri.jsonc'),
        watchFile: false,
        nativeConfigLocations: () => ({ configDir: nativeDir, customPath: null }),
      });
      cleanupFeatures.push(() => config.close());

      const usage = await createUsage(context, { mode: 'full' });
      cleanupFeatures.push(() => usage.close());

      const makeFresh = async () => {
        const m = createMigration(context, {
          gatewayId: 'gw-s19',
          catalog,
          config,
          usage,
          inventorySource: {
            runtimeVersion: '0.4.9',
            listProjects: async () => [
              {
                legacyHubId: 'hub-1',
                legacyHostId: 'self',
                legacyProjectId: 'prj-1',
                name: 'S19',
                localDirectory: '/work/s19',
                nativeWorkspaceId: 'ws-s19',
                gatewayId: 'gw-s19',
                deviceId: 'dev-s19',
              },
            ],
            listSessions: async () => [
              {
                legacyHubId: 'hub-1',
                legacyHostId: 'self',
                legacySessionId: 's19-ses-1',
                nativeWorkspaceId: 'ws-s19',
                nativeSessionId: 's19-ses-1',
                localDirectory: '/work/s19',
                gatewayId: 'gw-s19',
                deviceId: 'dev-s19',
                title: 'S19 Root',
              },
            ],
          },
          legacyPages: {
            listPage: async () => ({
              items: [{ nativeSessionId: 's19-ses-1', nativeWorkspaceId: 'ws-s19', title: 'S19 Root', activityUpdatedAt: 2000, contentRevision: 1 }],
              nextCursor: null,
            }),
          },
          serviceHooks: {
            switchReadPath: async () => {},
            freezeLegacyIngress: async () => {},
            activateSwarmIngress: async () => {},
            verifySwarmEntry: async () => ({ ok: true }),
          },
          legacyNetworkControl: {
            listLegacyPairings: async () => [],
            cancelPendingPairings: async () => ({ cancelledIds: [] }),
            revokeLegacyClients: async () => ({ revokedIds: [] }),
            disableLegacyRelay: async () => ({ disabled: true, preservePush: true }),
            disableManualHostSwitch: async () => ({ disabled: true }),
          },
        });
        await m.ready();
        return m;
      };

      // Identity spoofing rejected
      const m0 = await makeFresh();
      const spoofRes = await m0.handle(
        new Request('http://localhost/api/yuri/swarm/migration/inventory', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ principal: { deviceId: 'forged' } }),
        }),
        ownerCaller(self),
      );
      expect(spoofRes.status).toBe(403);

      // Step 1 -> forced exit
      await m0.runInventory();
      await m0.close();

      // Step 2 -> forced exit
      const m1 = await makeFresh();
      const enroll = await m1.runEnroll();
      expect(enroll.verifiedCount).toBe(2);
      await m1.close();

      // Step 3 -> forced exit
      const m2 = await makeFresh();
      const baseline = await m2.runBaseline();
      expect(baseline.complete).toBe(true);
      await m2.close();

      // Step 4 -> forced exit
      const m3 = await makeFresh();
      const impCfg = await m3.runImport({ category: 'config', operationId: 's19-cfg', itemIds: ['native:provider:local'] });
      const impUsage = await m3.runImport({
        category: 'usage',
        operationId: 's19-usage',
        sourceId: 'legacy:s19',
        cutoverTs: 10_000,
        usageRecords: [
          { recordId: 'u1', sid: 's19-ses-1', turnId: 't1', provider: 'local', model: 'm1', observedAt: 5000, costUsd: 1.25, tokens: { input: 100, output: 50 } },
        ],
      });
      expect(impCfg.ok).toBe(true);
      expect(impUsage.ok).toBe(true);
      await m3.close();

      // Step 5 -> forced exit
      const m4 = await makeFresh();
      const cut = await m4.cutoverService({ service: 'session', phase: 'both', ownerConfirmed: true, caller: self, entryMode: 'self_hosted' });
      expect(cut.ok).toBe(true);
      await m4.close();

      // Step 6 -> forced exit -> verify final status
      const m5 = await makeFresh();
      const ret = await m5.retireLegacyNetwork({ ownerConfirmed: true, caller: self, entryModes: ['self_hosted', 'official'] });
      expect(ret.ok).toBe(true);
      await m5.close();

      const mFinal = await makeFresh();
      cleanupFeatures.push(() => mFinal.close());
      const finalStatus = await mFinal.getStatus();
      expect(finalStatus.steps.inventory.status).toBe('completed');
      expect(finalStatus.steps.enroll.status).toBe('completed');
      expect(finalStatus.steps.baseline.status).toBe('completed');
      expect(finalStatus.steps.import.status).toBe('completed');
      expect(finalStatus.steps.cutover.status).toBe('completed');
      expect(finalStatus.steps.retire.status).toBe('completed');
      expect(finalStatus.cutoverStates.some((s) => s.service === 'session' && s.writePath === 'swarm')).toBe(true);
      expect(finalStatus.retiredAuthCount).toBeGreaterThanOrEqual(2);
    });
  });
});
