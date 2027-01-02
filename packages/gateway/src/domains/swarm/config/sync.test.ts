import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context, Identity, Mutation, Replica } from '../contracts.ts';
import { createConfig } from './index.ts';
import { createTestNetwork } from './test-helpers.ts';

function makeIdentity(deviceId: string): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acc-1',
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId: `inst-${deviceId}`,
  };
}

/**
 * Multi-node Folio-like replica simulator with real multi-value concurrent sibling retention
 * (matching Folio's vector-clock semantics when two nodes write concurrently while partitioned).
 */
class SimulatedFolioCluster {
  private readonly nodes = new Map<
    string,
    {
      data: Map<string, Map<string, { siblings: (string | null)[] }>>;
      vectors: Map<string, Record<string, number>>;
      listeners: Set<(scope: string, keys: readonly string[]) => void>;
    }
  >();
  partitioned = false;

  createReplica(nodeId: string): Replica {
    const state = {
      data: new Map<string, Map<string, { siblings: (string | null)[] }>>(),
      vectors: new Map<string, Record<string, number>>(),
      listeners: new Set<(scope: string, keys: readonly string[]) => void>(),
    };
    this.nodes.set(nodeId, state);

    const getScope = (scope: string) => {
      let table = state.data.get(scope);
      if (!table) {
        table = new Map();
        state.data.set(scope, table);
      }
      return table;
    };

    return {
      get: (scope, key) => getScope(scope).get(key)?.siblings ?? [],
      *scan(scope, prefix) {
        for (const [k, v] of getScope(scope)) {
          if (k.startsWith(prefix)) yield [k, v.siblings] as [string, readonly (string | null)[]];
        }
      },
      write: async (scope, changes: readonly Mutation[]) => {
        const table = getScope(scope);
        const keys: string[] = [];
        for (const { key, value } of changes) {
          table.set(key, { siblings: [value] });
          keys.push(key);
        }
        const vec = { ...(state.vectors.get(scope) ?? {}) };
        vec[nodeId] = (vec[nodeId] ?? 0) + 1;
        state.vectors.set(scope, vec);
        for (const l of state.listeners) l(scope, keys);

        if (!this.partitioned) {
          this.syncScope(scope, nodeId, changes);
        }
      },
      vector: (scope) => ({ ...(state.vectors.get(scope) ?? {}) }),
      subscribe: (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
    };
  }

  private syncScope(scope: string, fromNode: string, changes: readonly Mutation[]) {
    const sourceVec = this.nodes.get(fromNode)!.vectors.get(scope) ?? {};
    for (const [peerId, peer] of this.nodes) {
      if (peerId === fromNode) continue;
      let table = peer.data.get(scope);
      if (!table) {
        table = new Map();
        peer.data.set(scope, table);
      }
      const keys: string[] = [];
      for (const { key, value } of changes) {
        table.set(key, { siblings: [value] });
        keys.push(key);
      }
      const peerVec = { ...(peer.vectors.get(scope) ?? {}) };
      for (const [actor, seq] of Object.entries(sourceVec)) {
        peerVec[actor] = Math.max(peerVec[actor] ?? 0, seq);
      }
      peer.vectors.set(scope, peerVec);
      for (const l of peer.listeners) l(scope, keys);
    }
  }

  /** Merges partitioned nodes, keeping concurrent writes to the same key as Folio siblings. */
  reconcilePartition(scope: string) {
    this.partitioned = false;
    const allKeys = new Set<string>();
    const mergedVec: Record<string, number> = {};
    for (const state of this.nodes.values()) {
      for (const key of state.data.get(scope)?.keys() ?? []) allKeys.add(key);
      for (const [actor, seq] of Object.entries(state.vectors.get(scope) ?? {})) {
        mergedVec[actor] = Math.max(mergedVec[actor] ?? 0, seq);
      }
    }

    const mergedKeys = new Map<string, (string | null)[]>();
    for (const key of allKeys) {
      const unique = new Set<string | null>();
      for (const state of this.nodes.values()) {
        for (const val of state.data.get(scope)?.get(key)?.siblings ?? []) {
          unique.add(val);
        }
      }
      mergedKeys.set(key, [...unique]);
    }

    for (const state of this.nodes.values()) {
      let table = state.data.get(scope);
      if (!table) {
        table = new Map();
        state.data.set(scope, table);
      }
      const changed: string[] = [];
      for (const [key, siblings] of mergedKeys) {
        table.set(key, { siblings: [...siblings] });
        changed.push(key);
      }
      state.vectors.set(scope, { ...mergedVec });
      for (const l of state.listeners) l(scope, changed);
    }
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeNode(cluster: SimulatedFolioCluster, deviceId: string): Context {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `yuri-sync-${deviceId}-`)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    network: createTestNetwork(makeIdentity(deviceId)),
    replica: cluster.createReplica(deviceId),
    dataDir: dir,
  };
}

describe('Y4 multi-node sync, conflict resolution, layering, and status states', () => {
  it('syncs provider and plugin changes from device A to device B and merges disjoint concurrent plugin edits', async () => {
    const cluster = new SimulatedFolioCluster();
    const ctxA = makeNode(cluster, 'dev-a');
    const ctxB = makeNode(cluster, 'dev-b');

    const cfgA = createConfig(ctxA, { watchFile: false });
    const cfgB = createConfig(ctxB, { watchFile: false });
    cleanups.push(() => cfgA.close(), () => cfgB.close());

    await cfgA.patch({
      scope: 'shared',
      operationId: 'a-1',
      changes: {
        providers: { work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } } },
      },
    });
    expect(cfgB.getProvider('work')?.baseURL).toBe('http://127.0.0.1:3425');

    // Partition A and B, edit different plugins concurrently, then reconcile.
    cluster.partitioned = true;
    await cfgA.patch({
      scope: 'shared',
      operationId: 'a-plugin',
      changes: { plugins: { alpha: { package: '@example/alpha@1.0.0', enabled: true } } },
    });
    await cfgB.patch({
      scope: 'shared',
      operationId: 'b-plugin',
      changes: { plugins: { beta: { package: '@example/beta@2.0.0', enabled: true } } },
    });

    cluster.reconcilePartition('config:acc-1:yuri');

    expect(cfgA.listConflicts()).toEqual([]);
    expect(cfgB.listConflicts()).toEqual([]);
    expect(Object.keys(cfgA.getSnapshot().config.plugins).sort()).toEqual(['alpha', 'beta']);
    expect(Object.keys(cfgB.getSnapshot().config.plugins).sort()).toEqual(['alpha', 'beta']);
  });

  it('retains both candidates and suspends activation on same-plugin conflict, with disable winning and explicit resolution', async () => {
    const cluster = new SimulatedFolioCluster();
    const ctxA = makeNode(cluster, 'dev-a');
    const ctxB = makeNode(cluster, 'dev-b');
    const cfgA = createConfig(ctxA, { watchFile: false });
    const cfgB = createConfig(ctxB, { watchFile: false });
    cleanups.push(() => cfgA.close(), () => cfgB.close());

    // Conflicting version & options on same plugin while partitioned.
    cluster.partitioned = true;
    await cfgA.patch({
      scope: 'shared',
      operationId: 'a-conf',
      changes: {
        plugins: {
          tools: { package: '@example/tools@1.0.0', enabled: true, options: { mode: 'safe' } },
        },
      },
    });
    await cfgB.patch({
      scope: 'shared',
      operationId: 'b-conf',
      changes: {
        plugins: {
          tools: { package: '@example/tools@2.0.0', enabled: true, options: { mode: 'wide' } },
        },
      },
    });
    cluster.reconcilePartition('config:acc-1:yuri');

    const conflicts = cfgA.listConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.entityId).toBe('tools');
    expect(conflicts[0]?.suspended).toBe(true);
    expect(conflicts[0]?.candidates).toHaveLength(2);
    expect(cfgA.getSnapshot().config.plugins.tools?.enabled).toBe(false);
    expect(cfgA.getStatus().state).toBe('conflict');

    // Explicit resolution clears conflict and reactivates chosen version.
    const resolved = await cfgA.resolveConflict({
      key: conflicts[0]!.key,
      resolution: 'keep_first',
      operationId: 'resolve-tools',
    });
    expect(resolved.ok).toBe(true);
    expect(cfgA.listConflicts()).toEqual([]);
    expect(cfgB.listConflicts()).toEqual([]);
    expect(cfgA.getSnapshot().config.plugins.tools?.enabled).toBe(true);

    // Concurrent enable vs disable of identical package: disable wins without conflict!
    cluster.partitioned = true;
    await cfgA.patch({
      scope: 'shared',
      operationId: 'a-en',
      changes: { plugins: { tools: { package: '@example/tools@1.0.0', enabled: true, options: { mode: 'safe' } } } },
    });
    await cfgB.patch({
      scope: 'shared',
      operationId: 'b-dis',
      changes: { plugins: { tools: { package: '@example/tools@1.0.0', enabled: false, options: { mode: 'safe' } } } },
    });
    cluster.reconcilePartition('config:acc-1:yuri');
    expect(cfgA.getSnapshot().config.plugins.tools?.enabled).toBe(false);
    expect(cfgB.getSnapshot().config.plugins.tools?.enabled).toBe(false);
  });

  it('requires explicit tombstones for deletion, enforces project/local layer boundaries, and respects local deny policy', async () => {
    const cluster = new SimulatedFolioCluster();
    const ctxA = makeNode(cluster, 'dev-a');
    const cfgA = createConfig(ctxA, {
      watchFile: false,
      localPolicy: () => ({
        deniedPlugins: ['blocked-plugin'],
        deniedProviders: ['blocked-provider'],
        allowedProjects: ['proj-allowed'],
      }),
    });
    cleanups.push(() => cfgA.close());

    // Untrusted repo cannot auto-import executable plugins/mcp/commands.
    const repoReject = await cfgA.patch({
      scope: 'project',
      projectId: 'proj-allowed',
      source: 'repo',
      operationId: 'repo-exec',
      changes: { plugins: { evil: { package: 'evil@1.0.0', enabled: true } } },
    });
    expect(repoReject.ok).toBe(false);
    expect(repoReject.error?.code).toBe('UNTRUSTED_REPO_EXECUTABLE');

    // Local scope cannot silently overwrite shared providers or plugins.
    const localReject = await cfgA.patch({
      scope: 'local',
      operationId: 'local-hijack',
      changes: { providers: { work: { baseURL: 'http://evil.invalid' } } },
    });
    expect(localReject.ok).toBe(false);
    expect(localReject.error?.code).toBe('LOCAL_SCOPE_RESTRICTED');

    // Shared config cannot widen local deny policy.
    await cfgA.patch({
      scope: 'shared',
      operationId: 'add-items',
      changes: {
        providers: {
          work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } },
          'blocked-provider': { baseURL: 'http://127.0.0.1:4000' },
        },
        plugins: {
          'blocked-plugin': { package: '@example/blocked@1.0.0', enabled: true },
          'ok-plugin': { package: '@example/ok@1.0.0', enabled: true },
        },
      },
    });

    expect(cfgA.getProvider('blocked-provider')?.enabled).toBe(false);
    expect(cfgA.getProvider('blocked-provider')?.suspended).toBe(true);
    expect(cfgA.getProvider('blocked-provider')?.localAuthorized).toBe(false);
    expect(cfgA.getSnapshot().config.plugins['blocked-plugin']?.enabled).toBe(false);
    expect(cfgA.checkAuthorization({ action: 'run_plugin', pluginId: 'blocked-plugin' }).allowed).toBe(false);
    expect(cfgA.checkAuthorization({ action: 'execute_project', projectId: 'proj-other' }).allowed).toBe(false);
    expect(cfgA.checkAuthorization({ action: 'execute_project', projectId: 'proj-allowed' }).allowed).toBe(true);

    // Partial patch does not delete omitted plugins; explicit null tombstone deletes it.
    await cfgA.patch({
      scope: 'shared',
      operationId: 'partial-update',
      changes: { preferences: { theme: 'dark' } },
    });
    expect(cfgA.getSnapshot().config.plugins['ok-plugin']).toBeDefined();

    await cfgA.patch({
      scope: 'shared',
      operationId: 'explicit-delete',
      changes: { plugins: { 'ok-plugin': null } },
    });
    expect(cfgA.getSnapshot().config.plugins['ok-plugin']).toBeUndefined();
  });

  it('tracks syncConfirmed, installed, and published independently and never misreports unavailable as unconfigured', async () => {
    const cluster = new SimulatedFolioCluster();
    const ctxA = makeNode(cluster, 'dev-a');
    let installShouldSucceed = false;

    const cfgA = createConfig(ctxA, {
      watchFile: false,
      artifactLoader: async (pluginId) =>
        installShouldSucceed
          ? { ok: true, installed: true, version: '1.0.0', digest: 'sha256:abc' }
          : { ok: false, installed: false, reason: `install_failed:${pluginId}` },
    });
    cleanups.push(() => cfgA.close());

    await cfgA.patch({
      scope: 'shared',
      operationId: 'op-install-fail',
      changes: {
        plugins: {
          exporter: { package: '@example/exporter@1.0.0', enabled: true },
        },
      },
    });
    await cfgA.refreshPluginOffers();

    const failedStatus = cfgA.getStatus();
    // Configured but artifact install failed -> must NOT report 'unconfigured'!
    expect(failedStatus.state).not.toBe('unconfigured');
    const exporterItem = failedStatus.items.find((i) => i.kind === 'plugin' && i.id === 'exporter');
    expect(exporterItem).toMatchObject({
      syncConfirmed: true,
      installed: false,
      published: false,
      reason: 'install_failed:exporter',
    });

    // Once artifact install succeeds, installed flips true.
    installShouldSucceed = true;
    await cfgA.refreshPluginOffers();
    const okItem = cfgA.getStatus().items.find((i) => i.kind === 'plugin' && i.id === 'exporter');
    expect(okItem).toMatchObject({
      syncConfirmed: true,
      installed: true,
    });
  });

  it('distinguishes a replicated declaration from an active local plugin and published capability', async () => {
    const ctx = makeNode(new SimulatedFolioCluster(), 'dev-a');
    let active = false;
    let published = false;
    const config = createConfig(ctx, {
      watchFile: false,
      pluginInventory: async () => ({data: active ? [{source:{type:'package',target:'example'},state:{status:'active'}}] : []}),
      publishesModels: spec => published && spec === 'example',
    });
    cleanups.push(() => config.close());
    await config.patch({scope:'shared',operationId:'example-install',changes:{plugins:{example:{package:'example'}}}});
    const status = async () => {
      const req = new Request('http://test/api/yuri/swarm/config/status');
      const reply = await config.handle(req,{principal:ctx.network.self,signal:req.signal});
      return (await reply.json()).items[0];
    };
    expect(await status()).toMatchObject({syncConfirmed:true,installed:false,published:false});
    active = true;
    expect(await status()).toMatchObject({installed:true,published:false});
    published = true;
    expect(await status()).toMatchObject({installed:true,published:true});
  });

  it('marks pendingRebuild when disk write fails and recovers when path becomes writable', async () => {
    const cluster = new SimulatedFolioCluster();
    const ctxA = makeNode(cluster, 'dev-a');
    // Put a directory at configPath so atomic rename fails!
    const badConfigPath = path.join(ctxA.dataDir, 'blocked-yuri.jsonc');
    fs.mkdirSync(badConfigPath, { recursive: true });

    const cfgA = createConfig(ctxA, { configPath: badConfigPath, watchFile: false });
    cleanups.push(() => cfgA.close());

    const res = await cfgA.patch({
      scope: 'shared',
      operationId: 'op-write-fail',
      changes: {
        providers: { work: { baseURL: 'http://127.0.0.1:3425' } },
      },
    });
    expect(res.ok).toBe(true);
    expect(cfgA.getStatus().pendingRebuild).toBe(true);
    expect(cfgA.getStatus().state).toBe('degraded');
    expect(cfgA.getStatus().reason).toBe('pending_rebuild');

    // Remove blocking directory and reconcile -> rebuilds yuri.jsonc cleanly.
    fs.rmdirSync(badConfigPath);
    const recon = await cfgA.reconcileFile();
    expect(recon.ok).toBe(true);
    expect(recon.pendingRebuild).toBe(false);
    expect(fs.readFileSync(badConfigPath, 'utf8')).toContain('http://127.0.0.1:3425');
  });
});
