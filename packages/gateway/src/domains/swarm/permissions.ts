import path from 'node:path';
import { openSqliteDb } from '../../core/sqlite.ts';
import { FLEET_OPERATION_ACCESS, parseFleetOperation, permitsAccess } from './fleet/protocol.ts';
import { httpError } from '../auth/http.ts';
import { normalizeHostAnnotationsPatch, type AgentHostAccess } from '../remote-hosts/fleet-types.ts';
import type { Network } from './contracts.ts';
import { bindResponse } from './stream.ts';

export interface HostAccess {
  read(): AgentHostAccess;
  subscribe(listener: (access: AgentHostAccess) => void): () => void;
}

// The transport authenticates membership. Only operations that control the receiving host require a higher tier.
export function requiredAccess(service: string, request: Request): AgentHostAccess | undefined {
  switch (service) {
    case 'fleet': {
      const op = parseFleetOperation(request.url);
      return op ? FLEET_OPERATION_ACCESS.get(op) : undefined;
    }
    case 'catalog':
      return ['/page', '/watch', '/lookup', '/tasks'].includes(new URL(request.url).pathname) ? 'off' : 'full';
    case 'session':
      return ['/open', '/watch', '/receipt'].includes(new URL(request.url).pathname) ? 'off' : 'delegate';
    case 'knowledge': return request.method === 'GET' ? 'off' : 'full';
    case 'folio': case 'usage': case 'config': case 'config-secret-grant': return 'off';
    case 'workspace': {
      const path = new URL(request.url).pathname;
      if (path === '/api/shell' || path.startsWith('/api/shell/')) return 'full';
      if (path.startsWith('/api/stt/') || path.startsWith('/api/tts/') || path.startsWith('/api/dictation/')) return 'full';
      if (path === '/preview/channel' || path.startsWith('/api/terminal/') || path.startsWith('/api/voice/') && path !== '/api/voice/settings') return 'full';
      if (path.startsWith('/api/fs/') && !['stat','raw','read','list','find'].includes(path.slice('/api/fs/'.length))) return 'full';
      return 'read-only';
    }
    case 'worker': case 'provider': case 'models': return 'delegate';
    case 'plugin': case 'desktop': case 'clipboard': case 'node-update': return 'full';
    default: return undefined;
  }
}

const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim();

export type DeviceProfile = { name: string; description: string; revision: number };

type Listener = (access: AgentHostAccess) => void;
/** Device-local settings. A replicated config must never be able to expand inbound permissions. */
export async function openDevicePolicies(directory: string, transport: Network, hostAccess?: HostAccess) {
  const db = await openSqliteDb(path.join(directory, 'permissions.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS device_profiles (
    device_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, revision INTEGER NOT NULL
  )`);
  const profileQuery = db.prepare('SELECT name, description, revision FROM device_profiles WHERE device_id = ?');
  const saveProfile = db.prepare(`INSERT INTO device_profiles (device_id, name, description, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET name=excluded.name, description=excluded.description, revision=excluded.revision`);
  const deviceProfile = (deviceId: string) => closed ? undefined : profileQuery.get<DeviceProfile>(deviceId);
  function updateProfile(input: Record<string, unknown>) {
    const { deviceId, name, description, expectedRevision } = input;
    if (!validId(deviceId) || typeof name !== 'string' || typeof description !== 'string' || !Number.isSafeInteger(expectedRevision)
      || name.trim().length > 128 || /[\p{Cc}\u2028\u2029]/u.test(name)) {
      throw httpError(400, 'Invalid device profile', 'invalid_profile');
    }
    const normalized = normalizeHostAnnotationsPatch({ description });
    return db.transaction(() => {
      const revision = deviceProfile(deviceId)?.revision ?? 0;
      if (revision !== expectedRevision) throw httpError(409, 'Device profile changed', 'stale_profile');
      const next = { name: name.trim(), description: normalized.description ?? '', revision: revision + 1 };
      saveProfile.run(deviceId, next.name, next.description, next.revision);
      return next;
    });
  }
  let closed = false;
  const { self } = transport;
  const leases = new Map<AgentHostAccess, AbortController>();
  const listeners = new Set<Listener>();
  let local = hostAccess?.read() ?? 'full';
  const read = () => local;
  const unsubscribe = hostAccess?.subscribe(access => {
    local = access;
    for (const [tier, lease] of leases) {
      if (permitsAccess(access, tier)) continue;
      leases.delete(tier);
      lease.abort();
    }
    for (const listener of listeners) listener(access);
  });

  const network: Network = {
    self,
    list: service => transport.list(service),
    syncService: transport.syncService?.bind(transport),
    estimate: transport.estimate?.bind(transport),
    trafficSample: transport.trafficSample?.bind(transport),
    request: (eligible, request, onRoute) => transport.request(eligible, request, onRoute),
    publish: (service, metadata, handler) => transport.publish(service, metadata, async (request, caller) => {
      const peer = caller.principal;
      if (closed || peer.issuerId !== self.issuerId || peer.accountId !== self.accountId ||
        peer.networkId !== self.networkId || peer.appId !== self.appId || !validId(peer.deviceId) || !validId(peer.instanceId)) {
        return Response.json({ code: 'forbidden' }, { status: 403 });
      }
      if (peer.deviceId === self.deviceId && peer.instanceId === self.instanceId) return handler(request, caller);
      const tier = requiredAccess(service, request);
      if (!tier || !permitsAccess(local, tier)) return Response.json({ code: 'forbidden' }, { status: 403 });
      let lease = leases.get(tier);
      if (!lease) {
        lease = new AbortController();
        leases.set(tier, lease);
      }
      const signal = AbortSignal.any([lease.signal, caller.signal, request.signal]);
      const response = await handler(new Request(request, { signal }), { principal: peer, signal });
      if (!lease.signal.aborted) return bindResponse(response, signal);
      void response.body?.cancel().catch(() => {});
      return Response.json({ code: 'access_revoked' }, { status: 403 });
    }),
  };
  function onChange(listener: Listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  return { network, read, deviceProfile, updateProfile, onChange, close() {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    listeners.clear();
    for (const lease of leases.values()) lease.abort();
    leases.clear();
    db.close();
  } };
}
