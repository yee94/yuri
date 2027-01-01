import type { Feature, Network } from './contracts.ts';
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
import type { NetworkService } from './network/index.ts';
import { createDesktop } from './desktop/index.ts';
import { createNodes, type NodeUpdater } from './nodes.ts';
import { createSwarmTasks, type SwarmTasksBindings, type SwarmTasksFeature } from './tasks/index.ts';

export interface FeatureBindings {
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
    let tasksFeature: SwarmTasksFeature | null = null;
    const replica = await createReplica({ network, dataDir, paused: !!accounts, discoveryScope: `${catalogPrefix}projects`, authorizePeer: (peer, scope) => {
      if (signal.aborted) return false;
      const allowed = policies.read(peer.deviceId).allowedServices;
      if (!allowed.includes('folio')) return false;
      if (scope === 'usage') return allowed.includes('usage');
      if (scope.startsWith(catalogPrefix)) return allowed.includes('catalog');
      if (scope === `${tasksPrefix}catalog`) return allowed.includes('catalog');
      if (scope === `${tasksPrefix}knowledge`) return allowed.includes('knowledge');
      if (scope === `${tasksPrefix}node-update`) return allowed.includes('node-update');
      if (scope === `config:${network.self.accountId}:${network.self.appId}`) return allowed.includes('config');
      if (scope.startsWith('swarm.knowledge.')) return allowed.includes('knowledge');
      if (scope === `swarm.automation.schedule.${network.self.networkId}`) return allowed.includes('worker');
      return false;
    } });
    resources.push(() => replica.close());
    const isMirrorReady = () => hasLocalMirror(network, catalog.isMirrorReady());
    const monitor = accounts && await createMonitor({ network, dataDir, replica, accounts, isMirrorReady });
    if (monitor && accounts) {
      resources.push(() => monitor.close());
      const policy = monitor.getPolicy();
      await accounts.setRelayTransit(policy.allowRelayTransit);
      resources.push(replica.onSync(summary => {
        monitor.recordSyncResult(summary);
        tasksFeature?.notifySyncChanged();
      }));
      resources.push(monitor.onPolicyChange(() => {
        tasksFeature?.notifySyncChanged();
      }));
      await replica.setPaused(policy.paused);
      for (const name of ['sync', 'services', 'traffic']) routes.set(name, monitor);
    }
    resources.push(policies.onChange((deviceId, previous, next) => {
      const scopes = ['folio', 'catalog', 'usage', 'config', 'knowledge', 'worker', 'node-update'];
      const removed = scopes.some(s => previous.allowedServices.includes(s) && !next.allowedServices.includes(s));
      const added = scopes.some(s => !previous.allowedServices.includes(s) && next.allowedServices.includes(s));
      if (removed) replica.invalidatePeerAccess(deviceId);
      if (added && next.allowedServices.includes('folio')) {
        // The periodic reconciliation will retry if the peer is currently offline.
        void replica.onPeerOnline({ deviceId }).catch(() => {});
      }
      tasksFeature?.onPolicyChanged(deviceId, previous, next);
    }));
    signal.throwIfAborted();
    const context = { network, dataDir, replica };
    const catalogNetwork: Network = {
      ...network,
      publish(service, metadata, handler) {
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
        authorizeClipboard: peer => {
          if (signal.aborted) return false;
          const allowed = policies.read(peer.deviceId).allowedServices;
          return allowed.includes('desktop') && allowed.includes('clipboard');
        },
      });
      routes.set('desktop', desktop);
      resources.push(() => desktop.close());
      resources.push(policies.onChange((deviceId, previous, next) => {
        if (previous.allowedServices.includes('desktop') && !next.allowedServices.includes('desktop')) {
          desktop.disconnectDevice(deviceId);
        }
        desktop.setClipboardPermission(deviceId, next.allowedServices.includes('desktop') && next.allowedServices.includes('clipboard'));
      }));
    }
    const catalog = createCatalog({ network: catalogNetwork, dataDir, replica }, {
      ...bindings.catalog,
      subscribeTaskChanges: listener => tasksFeature?.subscribeChanged(listener) ?? (() => {}),
      onJoinProgress(progress) {
        tasksFeature?.notifySyncChanged();
        bindings.catalog?.onJoinProgress?.(progress);
      },
      ...(accounts && { isFirstDevice: () => accounts.getNetwork()?.firstDevice === true }),
      gatewayId: bindings.catalog?.gatewayId ?? network.self.instanceId,
    });
    resources.push(() => catalog.close());
    await catalog.ready();
    routes.set('catalog', catalog);
    signal.throwIfAborted();
    const usage = await createUsage(context);
    resources.push(() => usage.close());
    routes.set('usage', usage);
    const config = createConfig(context, { configPath: path.join(dataDir, 'yuri.jsonc'), pluginHost: bindings.pluginHost });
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
      monitor: monitor ?? null,
      automation,
      catalog,
      nodeUpdater: bindings.nodeUpdater ?? null,
      localBridge: bindings.tasks?.localBridge,
      localSources: bindings.tasks?.localSources,
      eventBus: bindings.tasks?.eventBus ?? bindings.automation?.eventBus,
      deviceName: bindings.tasks?.deviceName,
    });
    tasksFeature = tasks;
    resources.push(() => {
      tasksFeature = null;
      return tasks.close();
    });
    routes.set('tasks', tasks);
    resources.push(automation.subscribeTaskChanges(() => tasks.notifyAutomationChanged()));
    resources.push(network.publish('knowledge', { version: 1 }, async (request, caller) => {
      const pathname = new URL(request.url).pathname;
      if (signal.aborted || !policies.read(caller.principal.deviceId).allowedServices.includes('knowledge')) {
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
