import { host } from 'nsh';
import { record, text } from './model';
import { native } from './runtime';
import {
  SwarmError,
  type SwarmAccountState,
  type SwarmCatalogPageRequest,
  type SwarmCatalogPageResponse,
  type SwarmDeviceSummary,
  type SwarmIdentity,
  type SwarmNetworkEnvironment,
  type SwarmOpenErrorCode,
  type SwarmRoute,
  type SwarmRoutePath,
  type SwarmStatus,
  type SwarmWatchEvent,
} from './swarm-types';
import type {
  SwarmOpenStreamHandle,
  SwarmRouterTransport,
  SwarmServiceRequest,
  SwarmServiceResponse,
  SwarmStreamCallbacks,
} from './swarm-service-router';

const KNOWN_OPEN_CODES = new Set<SwarmOpenErrorCode>([
  'unavailable',
  'transportFailedBeforeDispatch',
  'stale_offer',
  'unsupported',
  'denied',
  'revoked',
  'cancelled',
  'delivery_unknown',
  'stale_membership',
  'cursor_expired',
  'not_signed_in',
  'already_signed_in',
  'issuer_mismatch',
  'invalid_ticket',
  'ticket_expired',
  'invalid_argument',
]);

const KNOWN_PATHS = new Set<SwarmRoutePath>(['local', 'lan', 'ipv6', 'udp', 'relay']);

export type SwarmAccountAction =
  | 'register'
  | 'signIn'
  | 'createLoginTicket'
  | 'redeemLoginTicket'
  | 'listPending'
  | 'approve'
  | 'reject'
  | 'revoke'
  | 'recover'
  | 'signOut'
  | 'claimDecision';

const KNOWN_ACCOUNT_STATES = new Set<SwarmAccountState>([
  'unconfigured',
  'unavailable',
  'signed_out',
  'pending',
  'active',
  'rejected',
  'expired',
  'revoked',
]);

function parseIdentity(value: unknown): SwarmIdentity | undefined {
  const obj = record(value);
  const issuerId = text(obj.issuerId);
  const accountId = text(obj.accountId);
  const networkId = text(obj.networkId);
  const appId = text(obj.appId);
  const deviceId = text(obj.deviceId);
  const instanceId = text(obj.instanceId);
  if (!issuerId || !accountId || !networkId || !appId || !deviceId || !instanceId) return undefined;
  return { issuerId, accountId, networkId, appId, deviceId, instanceId };
}

function parseDevices(value: unknown): SwarmDeviceSummary[] {
  if (!Array.isArray(value)) return [];
  const out: SwarmDeviceSummary[] = [];
  for (const item of value) {
    const obj = record(item);
    const deviceId = text(obj.deviceId);
    if (!deviceId) continue;
    const services = Array.isArray(obj.services)
      ? obj.services.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : [];
    out.push({
      deviceId,
      name: text(obj.name) || deviceId,
      online: obj.online === true,
      services,
    });
  }
  return out;
}

export function parseSwarmStatus(raw: unknown): SwarmStatus {
  const obj = record(raw);
  const available = obj.available === true;
  const self = parseIdentity(obj.self);
  // Strict truthfulness: never report connected=true unless native/gateway confirmed available + self identity.
  const connected = available && obj.connected === true && self !== undefined;
  const membershipEpoch =
    typeof obj.membershipEpoch === 'number' && Number.isSafeInteger(obj.membershipEpoch) && obj.membershipEpoch >= 0
      ? obj.membershipEpoch
      : undefined;
  const pendingCount =
    typeof obj.pendingCount === 'number' && Number.isSafeInteger(obj.pendingCount) && obj.pendingCount >= 0
      ? obj.pendingCount
      : undefined;
  const rawState = text(obj.accountState) as SwarmAccountState;
  const accountState = KNOWN_ACCOUNT_STATES.has(rawState) ? rawState : undefined;
  const directoryUrl = text(obj.directoryUrl) || undefined;
  const relayUrl = text(obj.relayUrl) || undefined;
  const issuerId = text(obj.issuerId) || undefined;
  const hasBuiltInProfile = typeof obj.hasBuiltInProfile === 'boolean' ? obj.hasBuiltInProfile : undefined;
  const usingBuiltInProfile = typeof obj.usingBuiltInProfile === 'boolean' ? obj.usingBuiltInProfile : undefined;
  const deviceId = text(obj.deviceId) || self?.deviceId || undefined;
  const instanceId = text(obj.instanceId) || self?.instanceId || undefined;
  const accountId = text(obj.accountId) || self?.accountId || undefined;
  const networkId = text(obj.networkId) || self?.networkId || undefined;
  const pendingJoinRequestId = text(obj.pendingJoinRequestId) || undefined;
  const reason = text(obj.reason) || (!available ? 'sdk_unavailable' : !connected ? 'disconnected' : undefined);
  return {
    available,
    connected,
    ...(accountState ? { accountState } : {}),
    ...(directoryUrl ? { directoryUrl } : {}),
    ...(relayUrl ? { relayUrl } : {}),
    ...(issuerId ? { issuerId } : {}),
    ...(hasBuiltInProfile !== undefined ? { hasBuiltInProfile } : {}),
    ...(usingBuiltInProfile !== undefined ? { usingBuiltInProfile } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(accountId ? { accountId } : {}),
    ...(networkId ? { networkId } : {}),
    ...(pendingJoinRequestId ? { pendingJoinRequestId } : {}),
    ...(pendingCount !== undefined ? { pendingCount } : {}),
    ...(self ? { self } : {}),
    ...(membershipEpoch !== undefined ? { membershipEpoch } : {}),
    devices: parseDevices(obj.devices),
    ...(reason ? { reason } : {}),
    vpnFree: obj.vpnFree !== false,
  };
}

export function mapSwarmError(error: unknown): SwarmError {
  if (error instanceof SwarmError) return error;
  const obj = record(error);
  const rawCode = text(obj.code);
  const message = error instanceof Error ? error.message : text(obj.message) || String(error ?? '');
  if (KNOWN_OPEN_CODES.has(rawCode as SwarmOpenErrorCode)) {
    return new SwarmError(rawCode as SwarmOpenErrorCode, message || rawCode);
  }
  for (const code of KNOWN_OPEN_CODES) {
    if (message === code || message.startsWith(`${code}:`)) {
      return new SwarmError(code, message);
    }
  }
  return new SwarmError('unavailable', message || 'unavailable');
}

/**
 * Reads real Swarm connectivity from the native host bridge.
 * Never fabricates `connected: true` when the native host or Tandem SDK is missing.
 */
export async function readSwarmStatus(): Promise<SwarmStatus> {
  if (!host.available()) {
    return {
      available: false,
      connected: false,
      devices: [],
      reason: 'native_bridge_unavailable',
      vpnFree: true,
    };
  }
  try {
    const raw = await native<unknown>('swarm.status');
    return parseSwarmStatus(raw);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    const reason = msg.includes('not granted') ? 'capability_not_granted' : 'sdk_unavailable';
    return {
      available: false,
      connected: false,
      devices: [],
      reason,
      vpnFree: true,
    };
  }
}

export async function configureSwarm(payload: {
  useBuiltIn?: boolean;
  directoryUrl?: string;
  issuerId?: string;
  relayUrl?: string;
  displayName?: string;
  allowLan?: boolean;
  allowRelay?: boolean;
  allowOfflineDirect?: boolean;
}): Promise<SwarmStatus> {
  if (!host.available()) {
    throw new SwarmError('unavailable', 'native_bridge_unavailable');
  }
  try {
    const raw = await native<unknown>('swarm.configure', payload);
    return parseSwarmStatus(raw);
  } catch (error) {
    throw mapSwarmError(error);
  }
}

export async function swarmAccountAction<T = Record<string, unknown>>(
  action: SwarmAccountAction,
  payload: Record<string, unknown> = {},
): Promise<T> {
  if (!host.available()) {
    throw new SwarmError('unavailable', 'native_bridge_unavailable');
  }
  try {
    return await native<T>(`swarm.account.${action}`, payload);
  } catch (error) {
    throw mapSwarmError(error);
  }
}

export function parseSwarmNetworkEnvironment(raw: unknown): SwarmNetworkEnvironment {
  const obj = record(raw);
  const rawType = text(obj.transportType);
  const transportType: SwarmNetworkEnvironment['transportType'] =
    rawType === 'wifi' || rawType === 'cellular' || rawType === 'wired' || rawType === 'other' || rawType === 'none'
      ? rawType
      : 'none';
  return {
    online: obj.online === true,
    transportType,
    lanAllowed: obj.lanAllowed !== false,
    relayAllowed: obj.relayAllowed !== false,
    offlineDirectAllowed: obj.offlineDirectAllowed === true,
    externalVpnActive: obj.externalVpnActive === true,
  };
}

function parseRoute(raw: unknown): SwarmRoute | null {
  const obj = record(raw);
  const offerObj = record(obj.offer);
  const id = text(offerObj.id);
  const service = text(offerObj.service);
  const instanceId = text(offerObj.instanceId);
  const deviceId = text(offerObj.deviceId);
  const revision = text(offerObj.revision);
  const expiresAt = typeof offerObj.expiresAt === 'number' ? offerObj.expiresAt : 0;
  const rawPath = text(obj.path);
  if (!id || !service || !instanceId || !deviceId || !KNOWN_PATHS.has(rawPath as SwarmRoutePath)) return null;
  return {
    offer: {
      id,
      service,
      instanceId,
      deviceId,
      revision,
      expiresAt,
      ...(typeof offerObj.generation === 'number' ? { generation: offerObj.generation } : {}),
      ...(typeof offerObj.major === 'number' ? { major: offerObj.major } : {}),
      ...(Array.isArray(offerObj.features)
        ? { features: offerObj.features.filter((f): f is string => typeof f === 'string') }
        : {}),
      metadata: record(offerObj.metadata),
    },
    path: rawPath as SwarmRoutePath,
    ...(text(obj.endpoint) ? { endpoint: text(obj.endpoint) } : {}),
    ...(typeof obj.rttMs === 'number' ? { rttMs: obj.rttMs } : {}),
    ...(typeof obj.failureRate === 'number' ? { failureRate: obj.failureRate } : {}),
    ...(typeof obj.load === 'number' ? { load: obj.load } : {}),
    observedAt: typeof obj.observedAt === 'number' ? obj.observedAt : Date.now(),
    expiresAt: typeof obj.expiresAt === 'number' ? obj.expiresAt : expiresAt,
  };
}

/**
 * Creates a SwarmRouterTransport backed by the iOS/Android in-app native bridge (`swarm.*`).
 * No VPN, no TUN, no system proxy.
 */
export function createNativeSwarmTransport(): {
  transport: SwarmRouterTransport;
  startWatch: (service: string, major?: number) => Promise<void>;
  refresh: () => Promise<SwarmStatus>;
  dispose: () => void;
} {
  let cachedStatus: SwarmStatus = {
    available: false,
    connected: false,
    devices: [],
    reason: 'sdk_unavailable',
    vpnFree: true,
  };
  let cachedEnv: SwarmNetworkEnvironment = {
    online: false,
    transportType: 'none',
    lanAllowed: true,
    relayAllowed: true,
    offlineDirectAllowed: false,
    externalVpnActive: false,
  };
  const routesByService = new Map<string, SwarmRoute[]>();
  const streamCallbacks = new Map<string, { route: SwarmRoute; callbacks: SwarmStreamCallbacks }>();
  let streamSeq = 0;

  const offWatch = host.available()
    ? host.on('swarm.watch.event', payload => {
        const event = record(payload) as Partial<SwarmWatchEvent> & Record<string, unknown>;
        const service = text(event.service);
        if (!service) return;
        if (event.type === 'snapshot' && Array.isArray(event.routes)) {
          const parsed = (event.routes as unknown[]).map(parseRoute).filter((r): r is SwarmRoute => r !== null);
          routesByService.set(service, parsed);
        } else if ((event.type === 'added' || event.type === 'changed') && event.route) {
          const parsed = parseRoute(event.route);
          if (!parsed) return;
          const prev = routesByService.get(service) ?? [];
          routesByService.set(service, [...prev.filter(r => r.offer.id !== parsed.offer.id), parsed]);
        } else if (event.type === 'removed') {
          const offerId = text(event.offerId);
          if (!offerId) return;
          const prev = routesByService.get(service) ?? [];
          routesByService.set(service, prev.filter(r => r.offer.id !== offerId));
        }
      })
    : () => {};

  const offNet = host.available()
    ? host.on('swarm.network.changed', payload => {
        cachedEnv = parseSwarmNetworkEnvironment(payload);
      })
    : () => {};

  const offStreamEvent = host.available()
    ? host.on('swarm.stream.event', payload => {
        const env = record(payload);
        const streamId = text(env.streamId);
        const entry = streamCallbacks.get(streamId);
        if (!entry) return;
        if (env.ready === true) {
          entry.callbacks.onReady(entry.route);
          return;
        }
        const type = text(env.type) || 'message';
        entry.callbacks.onEvent({ type, data: record(env.data) });
      })
    : () => {};

  const offStreamClosed = host.available()
    ? host.on('swarm.stream.closed', payload => {
        const env = record(payload);
        const streamId = text(env.streamId);
        const entry = streamCallbacks.get(streamId);
        if (!entry) return;
        streamCallbacks.delete(streamId);
        entry.callbacks.onClosed?.(text(env.reason) || undefined);
      })
    : () => {};

  async function refresh(): Promise<SwarmStatus> {
    cachedStatus = await readSwarmStatus();
    if (host.available()) {
      try {
        cachedEnv = parseSwarmNetworkEnvironment(await native<unknown>('swarm.network.state'));
      } catch {
        // Keep last observed network state.
      }
    }
    return cachedStatus;
  }

  async function startWatch(service: string, major = 1): Promise<void> {
    if (!host.available()) throw new SwarmError('unavailable', 'native_bridge_unavailable');
    try {
      const res = record(await native<unknown>('swarm.watch', { service, major }));
      if (Array.isArray(res.routes)) {
        routesByService.set(
          service,
          (res.routes as unknown[]).map(parseRoute).filter((r): r is SwarmRoute => r !== null),
        );
      }
    } catch (error) {
      throw mapSwarmError(error);
    }
  }

  const transport: SwarmRouterTransport = {
    identity: () => cachedStatus.self ?? null,
    networkEnvironment: () => cachedEnv,
    listRoutes: service => routesByService.get(service) ?? [],
    async request<T = unknown>(route: SwarmRoute, req: SwarmServiceRequest): Promise<SwarmServiceResponse<T>> {
      if (!host.available()) throw new SwarmError('unavailable', 'native_bridge_unavailable');
      try {
        const res = record(await native<unknown>('swarm.request', {
          service: req.service,
          instanceId: route.offer.instanceId,
          deviceId: route.offer.deviceId,
          offerId: route.offer.id,
          ...(route.offer.generation !== undefined ? { generation: route.offer.generation } : {}),
          ...(route.offer.revision ? { revision: route.offer.revision } : {}),
          path: route.path,
          ...(route.endpoint ? { endpoint: route.endpoint } : {}),
          method: req.method,
          requestPath: req.path,
          ...(req.body !== undefined ? { body: req.body } : {}),
          ...(req.headers ? { headers: req.headers } : {}),
        }));
        const status = typeof res.status === 'number' ? res.status : 500;
        return {
          status,
          headers: record(res.headers) as Record<string, string>,
          body: res.body as T,
        };
      } catch (error) {
        throw mapSwarmError(error);
      }
    },
    openStream(route: SwarmRoute, req: SwarmServiceRequest, callbacks: SwarmStreamCallbacks): SwarmOpenStreamHandle {
      const streamId = `swarm-stream-${Date.now()}-${++streamSeq}`;
      streamCallbacks.set(streamId, { route, callbacks });
      void native('swarm.stream.open', {
        streamId,
        service: req.service,
        instanceId: route.offer.instanceId,
        deviceId: route.offer.deviceId,
        offerId: route.offer.id,
        ...(route.offer.generation !== undefined ? { generation: route.offer.generation } : {}),
        ...(route.offer.revision ? { revision: route.offer.revision } : {}),
        path: route.path,
        ...(route.endpoint ? { endpoint: route.endpoint } : {}),
        method: req.method,
        requestPath: req.path,
        ...(req.headers ? { headers: req.headers } : {}),
        ...(req.body !== undefined ? { body: req.body } : {}),
      }).catch(error => {
        const mapped = mapSwarmError(error);
        const active = streamCallbacks.get(streamId);
        if (!active) return;
        streamCallbacks.delete(streamId);
        active.callbacks.onClosed?.(mapped.code);
      });
      return {
        close() {
          streamCallbacks.delete(streamId);
          void native('swarm.stream.close', { streamId }).catch(() => {});
        },
      };
    },
    async verifyAuthority() {
      const status = await refresh();
      if (!status.available || !status.connected || !status.self) {
        return { valid: false, reason: status.reason ?? 'revoked' };
      }
      return { valid: true, membershipEpoch: status.membershipEpoch };
    },
  };

  return {
    transport,
    startWatch,
    refresh,
    dispose() {
      offWatch();
      offNet();
      offStreamEvent();
      offStreamClosed();
      for (const streamId of streamCallbacks.keys()) {
        void native('swarm.stream.close', { streamId }).catch(() => {});
      }
      streamCallbacks.clear();
    },
  };
}

/**
 * Gateway HTTP bridge for Desktop or local-gateway backed environments,
 * aligned with IMPLEMENTATION.md (`/api/yuri/swarm/*`) and YC-api.md (`/api/yuri/swarm/catalog/*`).
 */
export function createGatewaySwarmBridge(request: (path: string, method?: string, body?: unknown) => Promise<unknown>) {
  return {
    async status(): Promise<SwarmStatus> {
      try {
        return parseSwarmStatus(await request('/api/yuri/swarm/status', 'GET'));
      } catch {
        return {
          available: false,
          connected: false,
          devices: [],
          reason: 'gateway_unreachable',
          vpnFree: true,
        };
      }
    },
    account: <T = unknown>(action: SwarmAccountAction, body: Record<string, unknown> = {}) =>
      request(`/api/yuri/swarm/account/${action}`, 'POST', body) as Promise<T>,
    catalogPage: <TItem = Record<string, unknown>>(req: SwarmCatalogPageRequest) =>
      request('/api/yuri/swarm/catalog/page', 'POST', req) as Promise<SwarmCatalogPageResponse<TItem>>,
    sessionOpen: (body: { sid: string; before?: string; limit?: number; knownContentRevision?: number; allowReplica?: boolean }) =>
      request('/api/yuri/swarm/catalog/session/open', 'POST', body),
    sessionCommand: (body: Record<string, unknown>) =>
      request('/api/yuri/swarm/catalog/session/command', 'POST', body),
    sessionReceipt: (body: { sid: string; commandId: string } | { projectId: string; createId: string }) =>
      request('/api/yuri/swarm/catalog/session/receipt', 'POST', body),
  };
}
