import { readBody } from '../auth/http.ts';
import type { Identity, Network } from './contracts.ts';
import { openDevicePolicies } from './permissions.ts';
import { createLocalTasksHost, type LocalTasksBridge, type LocalTasksHostOptions } from './tasks/index.ts';
import { createWorkspaceHost, hasLocalMirror, type WorkspaceFeature } from './workspace.ts';

interface Accounts {
  ready(): Promise<void>;
  getNetwork(): Network | null;
  status(): Promise<{ connected: boolean; available: boolean; reason?: string; self?: Identity; devices: readonly {
    deviceId: string; pending?: boolean; online?: boolean; services?: readonly string[];
  }[] }>;
  onIdentityChange(listener: (event: { network: Network | null }) => void): () => void;
  handleHttp(request: Request): Promise<Response>;
  close(): Promise<void>;
}

type Policies = Awaited<ReturnType<typeof openDevicePolicies>>;
type StartFeatures = (network: Network, directory: string, signal: AbortSignal, policies: Policies, localBridge?: LocalTasksBridge) => Promise<WorkspaceFeature>;
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'private, no-store' } });

export function createSwarmService(root: string, accounts: Accounts, start: StartFeatures,
  hostAccess?: Parameters<typeof openDevicePolicies>[2], tasksOptions?: LocalTasksHostOptions) {
  const localTasks = createLocalTasksHost(tasksOptions);
  let policies: Policies | undefined;
  const host = createWorkspaceHost(root, async (network, directory, signal) => {
    const grants = await openDevicePolicies(directory, network, hostAccess);
    try {
      signal.throwIfAborted();
      const features = await start(grants.network, directory, signal, grants, localTasks.bridge);
      if (!signal.aborted) policies = grants;
      return {
        handle: features.handle,
        isMirrorReady: features.isMirrorReady,
        async close() {
          grants.close();
          await features.close();
        },
      };
    } catch (error) {
      grants.close();
      throw error;
    }
  });
  let transition = Promise.resolve();
  let current: Network | null = null;
  function change({ network }: { network: Network | null }) {
    if (network === current) return;
    current = network;
    policies = undefined;
    localTasks.onWorkspaceChanged(network?.self.instanceId ?? null);
    transition = host.activate(network).catch(() => {
      // Account recovery and sign-out must remain accessible if local storage fails.
      if (network === current) current = null;
    });
  }
  const unsubscribe = accounts.onIdentityChange(change);
  const ready = accounts.ready().then(() => change({ network: accounts.getNetwork() }));
  void ready.catch(() => {});

  async function handle(request: Request) {
    const path = new URL(request.url).pathname.slice('/api/yuri/swarm/'.length);
    await ready;
    if (path.startsWith('account/')) {
      if (request.method === 'POST' && request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        return json({ code: 'json_required' }, 415);
      }
      const response = await accounts.handleHttp(request);
      await transition;
      return response;
    }
    await transition;
    if (path === 'status' && request.method === 'GET') {
      let snapshot = current;
      let status = await accounts.status();
      // Approval may arrive while a signed-out client is reading its pending status.
      // Re-read once against that workspace; never follow a switch between accounts.
      if (!snapshot && current) {
        snapshot = current;
        await transition;
        if (current !== snapshot) return json({ code: 'workspace_changed' }, 409);
        status = await accounts.status();
      }
      if (!current && !status.connected) {
        return json({ ...status, self: undefined, workspaceReady: false, mirrorReady: false, devices: [] });
      }
      if (snapshot !== current) return json({ code: 'workspace_changed' }, 409);
      const offers = status.connected && snapshot ? snapshot.list('catalog') : [];
      const mirrorReady = !!snapshot && hasLocalMirror(snapshot, host.mirrorReady, offers);
      const readyDevices = new Set(offers.filter(o => o.metadata.mirrorReady === true).map(o => o.deviceId));
      return json({ ...status, workspaceReady: host.ready, mirrorReady,
        ...(status.connected && !host.ready ? { workspaceError: 'workspace_initialization_failed' } : {}),
        devices: status.devices.map(device => {
          if (device.pending || !policies) return device;
          const self = snapshot?.self.deviceId === device.deviceId;
          const ready = self ? mirrorReady : readyDevices.has(device.deviceId);
          // A phone consumes a catalog without publishing one. Only a live Folio host can be joining.
          const hostKnown = self || (device.online && (ready || device.services?.includes('folio')));
          return { ...device, ...(self ? { access: policies.read() } : {}), fleetProfile: policies.deviceProfile(device.deviceId),
            ...(hostKnown ? { mirrorReady: ready } : {}) };
        }) });
    }
    if ((path === 'permissions' || path === 'device-profile') && request.method === 'PATCH') {
      const grants = policies;
      if (!grants) return json({ code: 'workspace_unavailable' }, 503);
      if (path === 'permissions') return json({ code: 'per_device_permissions_removed' }, 410);
      const input = await readBody(request);
      const status = await accounts.status();
      const self = grants.network.self;
      if (grants !== policies || !status.available || !status.connected || status.reason === 'offline_direct' ||
        status.self?.issuerId !== self.issuerId || status.self.accountId !== self.accountId || status.self.networkId !== self.networkId ||
        status.self.appId !== self.appId || status.self.deviceId !== self.deviceId || status.self.instanceId !== self.instanceId ||
        !status.devices.some(d => !d.pending && d.deviceId === input.deviceId)) {
        return json({ code: 'member_required' }, 403);
      }
      return json(grants.updateProfile(input));
    }
    if (path === 'tasks' || path.startsWith('tasks/')) {
      if (!host.ready) return localTasks.handle(request);
      const response = await host.handle(request);
      if (response.status === 503 && !host.ready) return localTasks.handle(request);
      return response;
    }
    return host.handle(request);
  }

  return {
    handle,
    localTasksBridge: localTasks.bridge,
    registerTaskSource: localTasks.registerSource,
    async close() {
      unsubscribe();
      policies = undefined;
      localTasks.close();
      try { await host.close(); } finally { await accounts.close(); }
    },
  };
}
