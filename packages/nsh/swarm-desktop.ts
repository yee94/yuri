import { host, platform } from 'nsh';
import { record, text } from './model';
import { native } from './runtime';

export const SWARM_DESKTOP_HOST_PREFIX = 'swarm:';

export type SwarmDesktopEndpoint = Readonly<{
  path: string;
  address: string;
}>;

export type SwarmDesktopTarget = Readonly<{
  hostId: string;
  deviceId: string;
  instanceId: string;
  name: string;
  offerId?: string;
  revision?: string;
  generation?: number;
  platform?: string;
  protocolVersion?: number;
  codecs?: readonly string[];
  virtualDisplay?: boolean;
  supported: boolean;
  enabled: boolean;
  endpoints?: readonly SwarmDesktopEndpoint[];
  source: 'native-swarm' | 'gateway-swarm';
}>;

export type SwarmDesktopOpenTarget = Readonly<{
  deviceId: string;
  instanceId: string;
  name: string;
  offerId?: string;
  revision?: string;
  generation?: number;
  endpoints?: readonly SwarmDesktopEndpoint[];
}>;

export type SwarmDesktopListResult = Readonly<{
  available: boolean;
  connected: boolean;
  targets: readonly SwarmDesktopTarget[];
  reason?: string;
}>;

export type SwarmDesktopFetchJson = (
  path: string,
) => Promise<Readonly<{ status: number; body: unknown }>>;

export type SwarmDesktopCallNative = (
  name: string,
  body?: Record<string, unknown>,
) => Promise<unknown>;

function isValidSwarmIdPart(value: string): boolean {
  if (!value || value.length > 512 || value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch <= 0x20 || ch === 0x7f) return false;
    const c = value[i];
    if (c === '/' || c === '\\' || c === '?' || c === '#') return false;
  }
  return true;
}

export function swarmDesktopHostId(deviceId: string, instanceId: string): string {
  return `${SWARM_DESKTOP_HOST_PREFIX}${deviceId}:${instanceId}`;
}

export function parseSwarmDesktopHostId(
  hostId: string | undefined | null,
): Readonly<{ deviceId: string; instanceId: string }> | null {
  if (typeof hostId !== 'string' || !hostId.startsWith(SWARM_DESKTOP_HOST_PREFIX)) return null;
  const rest = hostId.slice(SWARM_DESKTOP_HOST_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const deviceId = rest.slice(0, sep);
  const instanceId = rest.slice(sep + 1);
  if (!isValidSwarmIdPart(deviceId) || !isValidSwarmIdPart(instanceId)) return null;
  return { deviceId, instanceId };
}

export function isSwarmDesktopHostId(hostId: string | undefined | null): boolean {
  return parseSwarmDesktopHostId(hostId) !== null;
}

export function buildSwarmRemoteDesktopOpenPayload(target: SwarmDesktopTarget): SwarmDesktopOpenTarget {
  return {
    deviceId: target.deviceId,
    instanceId: target.instanceId,
    name: target.name,
    ...(target.offerId ? { offerId: target.offerId } : {}),
    ...(target.revision ? { revision: target.revision } : {}),
    ...(target.generation !== undefined ? { generation: target.generation } : {}),
    ...(target.endpoints && target.endpoints.length > 0 ? { endpoints: target.endpoints } : {}),
  };
}

function defaultFetchJson(): SwarmDesktopFetchJson {
  return async (path: string) => {
    if (!host.available()) return { status: 0, body: {} };
    const raw = record(await native<unknown>('runtime.request', { path, method: 'GET' }));
    const status = typeof raw.status === 'number' ? raw.status : 0;
    const rawBody = raw.body;
    if (typeof rawBody === 'string') {
      try {
        return { status, body: JSON.parse(rawBody) };
      } catch {
        return { status, body: {} };
      }
    }
    return { status, body: rawBody };
  };
}

function defaultCallNative(): SwarmDesktopCallNative {
  return async (name: string, body: Record<string, unknown> = {}) => {
    if (!host.available()) throw new Error('native_bridge_unavailable');
    return native<unknown>(name, body);
  };
}

function parseCodecs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((c): c is string => typeof c === 'string' && c.length > 0);
  return out.length > 0 ? out : undefined;
}

function sortTargets(list: SwarmDesktopTarget[]): SwarmDesktopTarget[] {
  return list.sort((a, b) => a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId));
}

async function listFromGateway(fetchJson: SwarmDesktopFetchJson, nowMs: number): Promise<SwarmDesktopListResult> {
  try {
    const res = await fetchJson('/api/yuri/swarm/desktop/offers?refresh=1');
    const body = record(res.body);
    if (res.status === 503 || res.status === 404) {
      return {
        available: true,
        connected: false,
        targets: [],
        reason: text(body.code) || (res.status === 503 ? 'workspace_unavailable' : 'unavailable'),
      };
    }
    if (res.status !== 200) {
      return {
        available: res.status > 0,
        connected: false,
        targets: [],
        reason: text(body.code) || `http_${res.status}`,
      };
    }
    const rawOffers = Array.isArray(body.offers) ? body.offers : [];
    const byKey = new Map<string, SwarmDesktopTarget>();
    for (const item of rawOffers) {
      const obj = record(item);
      const deviceId = text(obj.deviceId);
      const instanceId = text(obj.instanceId);
      if (!isValidSwarmIdPart(deviceId) || !isValidSwarmIdPart(instanceId)) continue;
      const expiresAt = typeof obj.expiresAt === 'number' ? obj.expiresAt : 0;
      if (expiresAt > 0 && expiresAt <= nowMs) continue;
      const meta = record(obj.metadata);
      const name = text(obj.name) || text(meta.name) || deviceId;
      const platformVal = text(obj.platform) || text(meta.platform) || undefined;
      const protocolVersion =
        typeof obj.protocolVersion === 'number'
          ? obj.protocolVersion
          : typeof meta.protocolVersion === 'number'
            ? meta.protocolVersion
            : undefined;
      const codecs = parseCodecs(obj.codecs) ?? parseCodecs(meta.codecs);
      const virtualDisplay =
        typeof obj.virtualDisplay === 'boolean'
          ? obj.virtualDisplay
          : typeof meta.virtualDisplay === 'boolean'
            ? meta.virtualDisplay
            : undefined;
      const key = `${deviceId}:${instanceId}`;
      byKey.set(key, {
        hostId: text(obj.hostId) || swarmDesktopHostId(deviceId, instanceId),
        deviceId,
        instanceId,
        name,
        ...(text(obj.id) ? { offerId: text(obj.id) } : {}),
        ...(text(obj.revision) ? { revision: text(obj.revision) } : {}),
        ...(platformVal ? { platform: platformVal } : {}),
        ...(protocolVersion !== undefined ? { protocolVersion } : {}),
        ...(codecs ? { codecs } : {}),
        ...(virtualDisplay !== undefined ? { virtualDisplay } : {}),
        supported: obj.supported !== false && meta.supported !== false,
        enabled: obj.enabled !== false && meta.enabled !== false,
        source: 'gateway-swarm',
      });
    }
    return {
      available: true,
      connected: true,
      targets: sortTargets([...byKey.values()]),
    };
  } catch {
    return { available: false, connected: false, targets: [], reason: 'unavailable' };
  }
}

async function listFromNative(callNative: SwarmDesktopCallNative, nowMs: number): Promise<SwarmDesktopListResult> {
  try {
    const statusRaw = record(await callNative('swarm.status', {}));
    const available = statusRaw.available === true;
    const selfObj = record(statusRaw.self);
    const selfInstanceId = text(selfObj.instanceId);
    const connected = available && statusRaw.connected === true && Boolean(selfInstanceId);
    if (!connected) {
      return {
        available,
        connected: false,
        targets: [],
        reason: text(statusRaw.reason) || (!available ? 'sdk_unavailable' : 'disconnected'),
      };
    }

    const deviceNames = new Map<string, string>();
    if (Array.isArray(statusRaw.devices)) {
      for (const item of statusRaw.devices) {
        const d = record(item);
        const id = text(d.deviceId);
        const name = text(d.name);
        if (id && name) deviceNames.set(id, name);
      }
    }

    const watchRaw = record(await callNative('swarm.watch', { service: 'desktop', major: 1 }));
    const routes = Array.isArray(watchRaw.routes) ? watchRaw.routes : [];
    const grouped = new Map<
      string,
      {
        deviceId: string;
        instanceId: string;
        name: string;
        offerId?: string;
        revision?: string;
        generation?: number;
        platform?: string;
        protocolVersion?: number;
        codecs?: string[];
        virtualDisplay?: boolean;
        supported: boolean;
        enabled: boolean;
        endpoints: SwarmDesktopEndpoint[];
        seenEndpoint: Set<string>;
      }
    >();

    for (const rawRoute of routes) {
      const r = record(rawRoute);
      const offer = record(r.offer);
      if (text(offer.service) !== 'desktop') continue;
      const deviceId = text(offer.deviceId);
      const instanceId = text(offer.instanceId);
      if (!isValidSwarmIdPart(deviceId) || !isValidSwarmIdPart(instanceId)) continue;
      if (instanceId === selfInstanceId) continue;
      const expiresAt = typeof offer.expiresAt === 'number' ? offer.expiresAt : 0;
      if (expiresAt > 0 && expiresAt <= nowMs) continue;

      const meta = record(offer.metadata);
      const key = `${deviceId}:${instanceId}`;
      let entry = grouped.get(key);
      if (!entry) {
        const name = text(meta.name) || deviceNames.get(deviceId) || deviceId;
        entry = {
          deviceId,
          instanceId,
          name,
          offerId: text(offer.id) || undefined,
          revision: text(offer.revision) || undefined,
          generation: typeof offer.generation === 'number' ? offer.generation : undefined,
          platform: text(meta.platform) || undefined,
          protocolVersion: typeof meta.protocolVersion === 'number' ? meta.protocolVersion : undefined,
          codecs: parseCodecs(meta.codecs),
          virtualDisplay: typeof meta.virtualDisplay === 'boolean' ? meta.virtualDisplay : undefined,
          supported: meta.supported !== false,
          enabled: meta.enabled !== false,
          endpoints: [],
          seenEndpoint: new Set(),
        };
        grouped.set(key, entry);
      }

      const routePath = text(r.path);
      const endpoint = text(r.endpoint);
      if (routePath && endpoint) {
        const epKey = `${routePath}|${endpoint}`;
        if (!entry.seenEndpoint.has(epKey)) {
          entry.seenEndpoint.add(epKey);
          entry.endpoints.push({ path: routePath, address: endpoint });
        }
      }
    }

    const targets: SwarmDesktopTarget[] = [];
    for (const entry of grouped.values()) {
      targets.push({
        hostId: swarmDesktopHostId(entry.deviceId, entry.instanceId),
        deviceId: entry.deviceId,
        instanceId: entry.instanceId,
        name: entry.name,
        ...(entry.offerId ? { offerId: entry.offerId } : {}),
        ...(entry.revision ? { revision: entry.revision } : {}),
        ...(entry.generation !== undefined ? { generation: entry.generation } : {}),
        ...(entry.platform ? { platform: entry.platform } : {}),
        ...(entry.protocolVersion !== undefined ? { protocolVersion: entry.protocolVersion } : {}),
        ...(entry.codecs ? { codecs: entry.codecs } : {}),
        ...(entry.virtualDisplay !== undefined ? { virtualDisplay: entry.virtualDisplay } : {}),
        supported: entry.supported,
        enabled: entry.enabled,
        ...(entry.endpoints.length > 0 ? { endpoints: entry.endpoints } : {}),
        source: 'native-swarm',
      });
    }

    return {
      available: true,
      connected: true,
      targets: sortTargets(targets),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    return {
      available: false,
      connected: false,
      targets: [],
      reason: msg.includes('not granted') ? 'capability_not_granted' : 'sdk_unavailable',
    };
  }
}

export async function listSwarmDesktopTargets(options?: {
  readonly mode?: 'auto' | 'gateway' | 'native';
  readonly fetchJson?: SwarmDesktopFetchJson;
  readonly callNative?: SwarmDesktopCallNative;
  readonly now?: () => number;
}): Promise<SwarmDesktopListResult> {
  const nowMs = (options?.now ?? Date.now)();
  const mode = options?.mode ?? 'auto';
  const fetchJson = options?.fetchJson ?? defaultFetchJson();
  const callNative = options?.callNative ?? defaultCallNative();

  if (mode === 'gateway') {
    return listFromGateway(fetchJson, nowMs);
  }
  if (mode === 'native') {
    return listFromNative(callNative, nowMs);
  }

  const osName = typeof platform?.os === 'string' ? platform.os : '';
  const preferNative = osName === 'ios' || osName === 'android';
  if (preferNative) {
    const nativeRes = await listFromNative(callNative, nowMs);
    if (nativeRes.connected || nativeRes.available) {
      return nativeRes;
    }
    return listFromGateway(fetchJson, nowMs);
  }
  return listFromGateway(fetchJson, nowMs);
}
