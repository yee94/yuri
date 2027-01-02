import type { Feature, Network } from './contracts.ts';
import { createSwarmPreview, type PreviewBindings, type SwarmPreview } from './preview.ts';
import { createRuntimeModels, type RuntimeModels } from './runtime-models.ts';
import { createModelSources, installedProviderPlugin } from './model-sources.ts';
import { hasLocalMirror, type WorkspaceFeature } from './workspace.ts';
import type { openDevicePolicies } from './permissions.ts';
import { createReplica } from './replica/index.ts';
import { createUsage, type SwarmUsageFeature } from './usage/index.ts';
import { readBody } from '../auth/http.ts';
import { createCatalog, deriveSpaceId, type CatalogOptions } from './catalog/index.ts';
import { createConfig } from './config/index.ts';
import { createProvider, type ProviderService } from './provider/index.ts';
import { createGatewayAutomation, type GatewayAutomationDeps } from './automation/index.ts';
import type { YuriPluginHostService } from '../../plugins/plugin-host.ts';
import path from 'node:path';
import { createFleet, type SwarmFleet, type SwarmFleetOptions } from './fleet/index.ts';
import { openSqliteDb } from '../../core/sqlite.ts';
import { createMonitor } from './monitor/index.ts';
import { MonitorStore } from './monitor/store.ts';
import { swarmRollout } from './rollout.ts';
import type { NetworkService } from './network/index.ts';
import { createDesktop } from './desktop/index.ts';
import { createNodes, type NodeUpdater } from './nodes.ts';
import { createSwarmTasks, type SwarmTasksBindings, type SwarmTasksFeature } from './tasks/index.ts';

export interface FeatureBindings {
  preview?: PreviewBindings;
  runtimeModels?: {
    configDir: string;
    pluginInventory: () => Promise<unknown>;
    project: (rows: Record<string, unknown>) => void;
    attach: (models: RuntimeModels | undefined) => void;
  };
  nodeUpdater?: NodeUpdater;
  accounts?: NetworkService;
  remoteDesktop?: Parameters<typeof createDesktop>[1];
  setConfig?: (config: ReturnType<typeof createConfig> | null) => void;
  catalog?: CatalogOptions;
  pluginHost?: YuriPluginHostService;
  automation?: Omit<GatewayAutomationDeps, 'usage'>;
  tasks?: SwarmTasksBindings;
  setProvider?: (provider: ProviderService | null) => void;
  setUsage?: (usage: SwarmUsageFeature | null) => void;
  fleet?: SwarmFleetOptions;
  setFleet?: (fleet: SwarmFleet | null) => void;
}

const KNOWLEDGE_ROUTE_PREFIX = '/api/yuri/swarm/automation/knowledge/';
const KNOWLEDGE_GET_ROUTE = /^(model|runs|policy|timeline|graph|backfills|(matter|memory|summary)\/[^/]+)$/;
const KNOWLEDGE_POST_ROUTE = /^(model|policy|initialize|mutate|memory\/[^/]+\/(forget|restore)|backfills\/[^/]+\/(pause|resume|cancel))$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isAllowedKnowledgeRoute(method: string, pathname: string): boolean {
  if (!pathname.startsWith(KNOWLEDGE_ROUTE_PREFIX)) return false;
  const sub = pathname.slice(KNOWLEDGE_ROUTE_PREFIX.length);
  const upper = method.toUpperCase();
  const pattern = upper === 'GET' ? KNOWLEDGE_GET_ROUTE : upper === 'POST' ? KNOWLEDGE_POST_ROUTE : null;
  if (!pattern || !pattern.test(sub)) return false;
  for (const segment of sub.split('/')) {
    if (!segment || segment === '.' || segment === '..') return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || hasControlChar(decoded)) {
      return false;
    }
  }
  return true;
}

export async function startFeatures(network: Network, dataDir: string, signal: AbortSignal,
  policies: Awaited<ReturnType<typeof openDevicePolicies>>, bindings: FeatureBindings = {}): Promise<WorkspaceFeature> {
  const routes = new Map<string, Feature>();
  const resources: Array<() => void | Promise<void>> = [];
  async function close() {
    routes.clear();
    const failures: unknown[] = [];
    while (resources.length) {
      try { await resources.pop()!(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Swarm shutdown failed');
  }
  try {
    const { accounts } = bindings;
    const spaceId = deriveSpaceId(network.self);
    const catalogPrefix = `catalog:${spaceId}:`;
    const tasksPrefix = `tasks:${spaceId}:`;
    let joining = false;
    let tasksFeature: SwarmTasksFeature | null = null;
    const canSyncScope = (_deviceId: string, scope: string) => {
      if (signal.aborted) return false;
      return scope === 'usage' || scope.startsWith(catalogPrefix) || scope.startsWith('swarm.knowledge.') ||
        scope === `${tasksPrefix}catalog` || scope === `${tasksPrefix}knowledge` || scope === `${tasksPrefix}node-update` ||
        scope === `config:${network.self.accountId}:${network.self.appId}` || scope === `swarm.automation.schedule.${network.self.networkId}`;
    };
    // Tandem snapshots endpoints at publish time. An in-flight first publication
    // cannot be refreshed by a later policy change until its lease is registered.
    const store = accounts && await MonitorStore.open(dataDir);
    if (store && accounts) {
      resources.push(() => store.close());
      signal.throwIfAborted();
      await accounts.setRelayTransit(store.loadPolicy(Date.now()).allowRelayTransit);
      signal.throwIfAborted();
    }
    const { multiSource } = swarmRollout(process.env);
    const replica = await createReplica({ network, dataDir, multiSource, paused: !!accounts, discoveryScope: `${catalogPrefix}projects`,
      authorizePeer: (peer, scope) => canSyncScope(peer.deviceId, scope) });
    resources.push(() => replica.close());
    const isMirrorReady = () => hasLocalMirror(network, catalog.isMirrorReady());
    const monitor = accounts && await createMonitor({ network, dataDir, replica, accounts, isMirrorReady, canSyncScope }, { store });
    if (monitor && accounts) {
      resources.push(() => monitor.close());
      const policy = monitor.getPolicy();
      signal.throwIfAborted();
      if (replica.onDiagnostic) resources.push(replica.onDiagnostic(event => {
        if (!signal.aborted) monitor.recordReplicaProgress(event);
      }));
      resources.push(replica.onSync(summary => monitor.recordSyncResult(summary)));
      await replica.setPaused(policy.paused);
      for (const name of ['sync', 'services', 'traffic']) routes.set(name, monitor);
    }
    resources.push(policies.onChange(() => tasksFeature?.onPolicyChanged()));
    signal.throwIfAborted();
    const context = { network, dataDir, replica };
    let preview: SwarmPreview | undefined;
    const catalogNetwork: Network = {
      ...network,
      publish(service, metadata, handler) {
        if (service === 'workspace') return network.publish(service, metadata, (request, caller) => {
          const route = new URL(request.url).pathname;
          if (preview && (route.startsWith('/api/') || route === '/preview/channel')) return preview.receive(request, caller);
          return handler(request, caller);
        });
        if (service !== 'catalog') return network.publish(service, metadata, handler);
        return network.publish(service, metadata, async (request, caller) => {
          const pathname = new URL(request.url).pathname;
          if (pathname === '/tasks' || pathname === '/tasks/command') {
            if (!tasksFeature) return Response.json({ code: 'tasks_unavailable' }, { status: 503 });
            return tasksFeature.handlePeerRequest(request, caller);
          }
          return handler(request, caller);
        });
      },
    };
    if (bindings.nodeUpdater) {
      const nodes = createNodes(network, bindings.nodeUpdater);
      routes.set('nodes', nodes);
      resources.push(() => nodes.close());
    }
    if (bindings.remoteDesktop) {
      const desktop = createDesktop(network, bindings.remoteDesktop, {
        authorizeClipboard: () => !signal.aborted && policies.read() === 'full',
      });
      routes.set('desktop', desktop);
      resources.push(() => desktop.close());
      resources.push(policies.onChange(access => {
        const active = desktop.getActiveSession();
        if (active && access !== 'full') desktop.disconnectDevice(active.deviceId);
      }));
    }
    const handoff = process.env.YURI_MIRROR_HANDOFF;
    const designated = `${spaceId}:${network.self.deviceId}:${network.self.instanceId}:`;
    const catalog = createCatalog({ network: catalogNetwork, dataDir, replica }, {
      ...bindings.catalog,
      subscribeTaskChanges: listener => tasksFeature?.subscribeChanged(listener) ?? (() => {}),
      onJoinProgress(progress) {
        if (joining) {
          joining = !progress.mirrorReady;
          tasksFeature?.notifySyncChanged();
        }
        bindings.catalog?.onJoinProgress?.(progress);
      },
      ...(accounts && { isFirstDevice: () => accounts.getNetwork()?.firstDevice === true }),
      ...(accounts && handoff?.startsWith(designated) && {
        async handoffPeers() {
          const status = await accounts.status();
          if (signal.aborted || !status.connected || status.accountState !== 'active' || !status.self ||
              deriveSpaceId(status.self) !== spaceId || status.self.instanceId !== network.self.instanceId ||
              status.self.deviceId !== network.self.deviceId || !status.membershipEpoch ||
              handoff !== `${designated}${status.membershipEpoch}` || status.pendingCount ||
              !status.devices.some(d => d.deviceId === network.self.deviceId && d.role === 'approver') ||
              status.devices.some(d => d.pending || d.role !== 'approver')) return null;
          return status.devices.filter(d => d.deviceId !== network.self.deviceId).map(d => d.deviceId);
        },
      }),
      gatewayId: bindings.catalog?.gatewayId ?? network.self.instanceId,
    });
    resources.push(() => catalog.close());
    await catalog.ready();
    if (bindings.preview) {
      preview = createSwarmPreview(network, signal, bindings.preview, catalog.localPreviewRoot);
      bindings.preview.attach(preview);
      resources.push(policies.onChange(access => { if (access !== 'full') bindings.preview?.retireTerminals?.(); }));
      resources.push(() => { bindings.preview?.attach(undefined); bindings.preview?.retireTerminals?.(); preview = undefined; });
    }
    routes.set('catalog', catalog);
    signal.throwIfAborted();
    const usage = await createUsage(context);
    resources.push(() => usage.close());
    routes.set('usage', usage);
    let publishedModels: Set<string> | undefined;
    const config = createConfig(context, {
      configPath: path.join(dataDir, 'yuri.jsonc'), pluginHost: bindings.pluginHost,
      pluginInventory: bindings.runtimeModels?.pluginInventory,
      publishesModels: spec => publishedModels?.has(spec) === true,
    });
    resources.push(() => config.close());
    routes.set('config', config);
    const provider = createProvider(context, { config, usage });
    resources.push(() => provider.close());
    routes.set('provider', provider);
    const automation = createGatewayAutomation(context, { ...bindings.automation, usage, resolveKnowledgeSource: catalog.resolveKnowledgeSource });
    resources.push(() => automation.close());
    await automation.ready;
    routes.set('automation', automation);
    const tasks = await createSwarmTasks({
      context,
      policies,
      isMirrorReady,
      automation,
      catalog,
      nodeUpdater: bindings.nodeUpdater ?? null,
      localBridge: bindings.tasks?.localBridge,
      localSources: bindings.tasks?.localSources,
      eventBus: bindings.tasks?.eventBus ?? bindings.automation?.eventBus,
      deviceName: bindings.tasks?.deviceName,
    });
    tasksFeature = tasks;
    joining = catalog.getInitialJoinProgress() !== null;
    resources.push(() => {
      tasksFeature = null;
      return tasks.close();
    });
    routes.set('tasks', tasks);
    resources.push(automation.subscribeTaskChanges(() => tasks.notifyAutomationChanged()));
    resources.push(network.publish('knowledge', { version: 1 }, async (request, caller) => {
      const pathname = new URL(request.url).pathname;
      if (signal.aborted) {
        return Response.json({ error: 'forbidden' }, { status: 403 });
      }
      if (!isAllowedKnowledgeRoute(request.method, pathname)) return Response.json({ error: 'not_found' }, { status: 404 });
      return automation.handle(request, caller);
    }));
    const db = await openSqliteDb(path.join(dataDir, 'fleet.sqlite'));
    resources.push(() => db.close());
    const fleet = createFleet(network, { ...bindings.fleet, db, deviceProfile: policies.deviceProfile });
    resources.push(() => fleet.close());
    signal.throwIfAborted();
    bindings.setFleet?.(fleet);
    resources.push(() => bindings.setFleet?.(null));
    bindings.setProvider?.(provider);
    resources.push(() => bindings.setProvider?.(null));
    bindings.setUsage?.(usage);
    resources.push(() => bindings.setUsage?.(null));
    bindings.setConfig?.(config);
    resources.push(() => bindings.setConfig?.(null));
    if (bindings.runtimeModels) {
      const { configDir, project, attach } = bindings.runtimeModels;
      const sources = createModelSources(() => config.getSnapshot().config, installedProviderPlugin(configDir));
      publishedModels = sources.published;
      resources.push(sources.close);
      const models = createRuntimeModels(network, signal, sources.read, project);
      resources.push(() => { attach(undefined); models.close(); });
      attach(models);
    }
    return { close, isMirrorReady: () => catalog.isMirrorReady(), async handle(request, caller) {
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/yuri/swarm/sync/trigger' && request.method === 'POST') {
        const { scope } = await readBody(request);
        if (scope !== undefined && (typeof scope !== 'string' || !scope.trim() || scope.length > 512)) {
          return Response.json({ code: 'invalid_scope' }, { status: 400 });
        }
        if (monitor?.getPolicy().paused) return Response.json({ state: 'paused', mirrorReady: isMirrorReady() }, { status: 409 });
        const end = monitor?.beginSync(scope);
        try {
          const { peersAttempted, peersSucceeded, peersSkippedUnauthorized, pushedOps, pulledOps, results } = await replica.sync(scope);
          const gaps = results.reduce((count, row) => count + row.gaps.length, 0);
          caller.signal.throwIfAborted();
          const hosted = monitor?.getPolicy().hostedEnabled ? await monitor.syncHosted(scope, caller.signal) : undefined;
          const incomplete = peersSucceeded !== peersAttempted || gaps > 0 || hosted?.ok === false;
          const mirrorReady = isMirrorReady();
          const state = incomplete ? 'partial' : !peersAttempted && !hosted?.scopes.length ? 'offline' : mirrorReady ? 'synced' : 'partial';
          return Response.json({ state, mirrorReady, peersAttempted, peersSucceeded, peersSkippedUnauthorized, pushedOps, pulledOps, gaps,
            ...(hosted && { hosted: { ok: hosted.ok, code: hosted.code, scopes: hosted.scopes.length } }),
          }, { headers: { 'cache-control': 'private, no-store' } });
        } finally {
          end?.();
        }
      }
      const name = /^\/api\/yuri\/swarm\/([^/]+)/.exec(pathname)?.[1];
      const feature = name && routes.get(name);
      if (!feature) return Response.json({ code: 'not_found' }, { status: 404 });
      return feature.handle(request, caller);
    } };
  } catch (error) {
    await close();
    throw error;
  }
}
