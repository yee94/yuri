import { host } from 'nsh';
import { formatMobileSwarmIdentityKey, resolveMobileSwarmIdentity } from './mobile-swarm-home';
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
      ...(typeof obj.mirrorReady === 'boolean' ? { mirrorReady: obj.mirrorReady } : {}),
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
  const mirrorReady = typeof obj.mirrorReady === 'boolean' ? obj.mirrorReady : undefined;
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
    ...(mirrorReady !== undefined ? { mirrorReady } : {}),
    ...(accountState ? { accountState } : {}),
    ...(directoryUrl ? { directoryUrl } : {}),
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

export type SwarmRoutesChangeEvent = Readonly<{
  service: string;
  type: 'snapshot' | 'added' | 'changed' | 'removed' | 'stale' | 'network';
  reason?: string;
}>;

function canonicalCoverageSignature(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const scopes = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  const parts: string[] = [];
  for (const [scope, rawVec] of scopes) {
    if (!rawVec || typeof rawVec !== 'object' || Array.isArray(rawVec)) continue;
    const actors = Object.entries(rawVec as Record<string, unknown>)
      .filter(([, seq]) => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([actor, seq]) => `${actor}=${seq}`);
    parts.push(`${scope}:${actors.join(',')}`);
  }
  return parts.join(';');
}

function routeListSignature(routes: readonly SwarmRoute[], nowMs = Date.now()): string {
  if (routes.length === 0) return '';
  const entries = routes.map(route => {
    const mirrorFlag =
      route.offer.metadata.mirrorReady === true
        ? '1'
        : route.offer.metadata.mirrorReady === false
          ? '0'
          : '?';
    const readOnlyFlag = route.offer.metadata.readOnly === true ? '1' : '0';
    const liveFlag = route.expiresAt > nowMs && route.offer.expiresAt > nowMs ? 'live' : 'exp';
    return [
      route.offer.id,
      route.offer.service,
      route.offer.instanceId,
      route.offer.deviceId,
      route.offer.revision,
      route.offer.generation ?? '',
      route.offer.major ?? 1,
      mirrorFlag,
      readOnlyFlag,
      canonicalCoverageSignature(route.offer.metadata.coverage),
      route.path,
      route.endpoint ?? '',
      liveFlag,
    ].join('\0');
  });
  entries.sort();
  return entries.join('\n');
}

function mergeIncomingRoute(prev: readonly SwarmRoute[], incoming: SwarmRoute): SwarmRoute[] {
  const next = prev.filter(existing => {
    if (existing.offer.id !== incoming.offer.id) return true;
    const sameEndpoint = existing.path === incoming.path && (existing.endpoint ?? '') === (incoming.endpoint ?? '');
    if (sameEndpoint) return false;
    // Drop stale paths of the same offer when revision or mirrorReady transitions.
    if (existing.offer.revision !== incoming.offer.revision) return false;
    if (existing.offer.metadata.mirrorReady !== incoming.offer.metadata.mirrorReady) return false;
    return true;
  });
  next.push(incoming);
  return next;
}

/**
 * Creates a SwarmRouterTransport backed by the iOS/Android in-app native bridge (`swarm.*`).
 * No VPN, no TUN, no system proxy.
 */
export function createNativeSwarmTransport(): {
  transport: SwarmRouterTransport;
  startWatch: (service: string, major?: number) => Promise<void>;
  hasWatched: (service: string) => boolean;
  subscribeRoutes: (listener: (event: SwarmRoutesChangeEvent) => void) => () => void;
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
  const routeSignaturesByService = new Map<string, string>();
  const watchedServices = new Set<string>();
  const routeListeners = new Set<(event: SwarmRoutesChangeEvent) => void>();
  const streamCallbacks = new Map<string, { route: SwarmRoute; callbacks: SwarmStreamCallbacks }>();
  let streamSeq = 0;

  function emitRoutesChanged(event: SwarmRoutesChangeEvent) {
    for (const listener of [...routeListeners]) {
      if (routeListeners.has(listener)) {
        try {
          listener(event);
        } catch {
          // Isolate listener failures.
        }
      }
    }
  }

  function commitRoutes(
    service: string,
    nextRoutes: SwarmRoute[],
    type: SwarmRoutesChangeEvent['type'],
    reason?: string,
    forceEmit = false,
  ) {
    const prevSig = routeSignaturesByService.get(service) ?? '';
    const nextSig = routeListSignature(nextRoutes);
    routesByService.set(service, nextRoutes);
    if (forceEmit || prevSig !== nextSig) {
      routeSignaturesByService.set(service, nextSig);
      emitRoutesChanged({ service, type, ...(reason ? { reason } : {}) });
    }
  }

  const offWatch = host.available()
    ? host.on('swarm.watch.event', payload => {
        const event = record(payload) as Partial<SwarmWatchEvent> & Record<string, unknown>;
        const service = text(event.service);
        if (!service) return;
        if (event.type === 'snapshot' && Array.isArray(event.routes)) {
          const parsed = (event.routes as unknown[]).map(parseRoute).filter((r): r is SwarmRoute => r !== null);
          commitRoutes(service, parsed, 'snapshot');
        } else if (event.type === 'added' || event.type === 'changed') {
          let nextRoutes = routesByService.get(service) ?? [];
          let applied = false;
          if (Array.isArray(event.routes)) {
            for (const rawRoute of event.routes as unknown[]) {
              const parsed = parseRoute(rawRoute);
              if (parsed) {
                nextRoutes = mergeIncomingRoute(nextRoutes, parsed);
                applied = true;
              }
            }
          } else if (event.route) {
            const parsed = parseRoute(event.route);
            if (parsed) {
              nextRoutes = mergeIncomingRoute(nextRoutes, parsed);
              applied = true;
            }
          }
          if (applied) {
            commitRoutes(service, nextRoutes, event.type);
          }
        } else if (event.type === 'removed') {
          const offerId = text(event.offerId);
          const instanceId = text(event.instanceId);
          if (!offerId && !instanceId) return;
          const prev = routesByService.get(service) ?? [];
          const next = prev.filter(r => {
            if (offerId) return r.offer.id !== offerId;
            return r.offer.instanceId !== instanceId;
          });
          commitRoutes(service, next, 'removed', text(event.reason) || undefined);
        } else if (event.type === 'stale') {
          const reason = text(event.reason) || 'disconnected';
          watchedServices.delete(service);
          if (reason === 'revoked') {
            commitRoutes(service, [], 'stale', reason, true);
          } else {
            emitRoutesChanged({ service, type: 'stale', reason });
          }
        }
      })
    : () => {};

  const offNet = host.available()
    ? host.on('swarm.network.changed', payload => {
        const prevEnv = cachedEnv;
        const nextEnv = parseSwarmNetworkEnvironment(payload);
        cachedEnv = nextEnv;
        if (
          prevEnv.online !== nextEnv.online ||
          prevEnv.lanAllowed !== nextEnv.lanAllowed ||
          prevEnv.relayAllowed !== nextEnv.relayAllowed ||
          prevEnv.offlineDirectAllowed !== nextEnv.offlineDirectAllowed
        ) {
          if (!prevEnv.online && nextEnv.online) {
            watchedServices.clear();
          }
          emitRoutesChanged({
            service: 'catalog',
            type: 'network',
            reason: nextEnv.online ? 'online' : 'offline',
          });
        }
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
    const prevIdentity = resolveMobileSwarmIdentity(cachedStatus);
    const prevConnected = cachedStatus.connected;
    const nextStatus = await readSwarmStatus();
    const nextIdentity = resolveMobileSwarmIdentity(nextStatus);
    const prevKey = prevIdentity ? formatMobileSwarmIdentityKey(prevIdentity) : null;
    const nextKey = nextIdentity ? formatMobileSwarmIdentityKey(nextIdentity) : null;
    cachedStatus = nextStatus;
    if (!nextIdentity || prevKey !== nextKey) {
      routesByService.clear();
      routeSignaturesByService.clear();
      watchedServices.clear();
    } else if (!prevConnected && nextStatus.connected) {
      watchedServices.clear();
    }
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
      watchedServices.add(service);
      if (Array.isArray(res.routes)) {
        const parsed = (res.routes as unknown[]).map(parseRoute).filter((r): r is SwarmRoute => r !== null);
        commitRoutes(service, parsed, 'snapshot');
      }
    } catch (error) {
      throw mapSwarmError(error);
    }
  }

  const transport: SwarmRouterTransport = {
    identity: () => resolveMobileSwarmIdentity(cachedStatus),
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
    hasWatched: service => watchedServices.has(service),
    subscribeRoutes(listener) {
      routeListeners.add(listener);
      return () => {
        routeListeners.delete(listener);
      };
    },
    refresh,
    dispose() {
      offWatch();
      offNet();
      offStreamEvent();
      offStreamClosed();
      routeListeners.clear();
      watchedServices.clear();
      routesByService.clear();
      routeSignaturesByService.clear();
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
