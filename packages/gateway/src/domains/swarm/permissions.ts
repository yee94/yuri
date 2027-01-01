import path from 'node:path';
import { openSqliteDb } from '../../core/sqlite.ts';
import { isRecord } from '../../core/values.ts';
import { httpError } from '../auth/http.ts';
import { AGENT_HOST_ACCESS_VALUES, normalizeHostAnnotationsPatch, type AgentHostAccess } from '../remote-hosts/fleet-types.ts';
import type { Network } from './contracts.ts';
import { bindResponse } from './stream.ts';

const services = new Set(['catalog', 'folio', 'session', 'workspace', 'plugin', 'provider', 'worker', 'desktop', 'clipboard', 'usage', 'config', 'knowledge', 'node-update']);
const fleetOperations = new Map<string, AgentHostAccess>([
  ['profile', 'read-only'], ['delegate', 'delegate'], ['status', 'delegate'], ['cancel', 'delegate'],
  ['read', 'full'], ['write', 'full'], ['edit', 'full'], ['grep', 'full'], ['exec', 'full'],
]);
const permits = (actual: AgentHostAccess, required: AgentHostAccess) =>
  AGENT_HOST_ACCESS_VALUES.indexOf(actual) >= AGENT_HOST_ACCESS_VALUES.indexOf(required);
const isAccess = (value: unknown): value is AgentHostAccess => AGENT_HOST_ACCESS_VALUES.some(level => level === value);
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim();

export type DevicePolicy = { access: AgentHostAccess; allowedServices: string[]; policyRevision: number };
export type DeviceProfile = { name: string; description: string; revision: number };

/** Device-local settings. A replicated config must never be able to expand inbound permissions. */
export async function openDevicePolicies(directory: string, transport: Network, hostAccess?: () => Promise<AgentHostAccess>) {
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
  db.exec(`CREATE TABLE IF NOT EXISTS grants (
    device_id TEXT PRIMARY KEY, access TEXT NOT NULL, services TEXT NOT NULL, revision INTEGER NOT NULL
  )`);
  const lookup = db.prepare('SELECT access, services, revision FROM grants WHERE device_id = ?');
  const save = db.prepare(`INSERT INTO grants(device_id, access, services, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET access=excluded.access, services=excluded.services, revision=excluded.revision`);
  let closed = false;
  const { self } = transport;
  const leases = new Map<string, Map<string, AbortController>>();
  type Listener = (deviceId: string, previous: DevicePolicy, next: DevicePolicy) => void;
  const listeners = new Set<Listener>();

  function read(deviceId: string): DevicePolicy {
    const row = lookup.get<{ access: AgentHostAccess; services: string; revision: number }>(deviceId);
    // Membership permits directory replication only. An explicit policy, even an empty one, always wins.
    if (!row) return { access: 'off', allowedServices: ['catalog', 'folio'], policyRevision: 0 };
    return { access: row.access, allowedServices: JSON.parse(row.services), policyRevision: row.revision };
  }

  function update(input: unknown) {
    if (!isRecord(input)) throw httpError(400, 'Invalid device policy', 'invalid_policy');
    const { deviceId, access, allowedServices, expectedRevision } = input;
    if (!validId(deviceId) || deviceId === self.deviceId || !isAccess(access) || !Number.isSafeInteger(expectedRevision)
      || !Array.isArray(allowedServices) || allowedServices.length > services.size
      || (allowedServices.includes('clipboard') && !allowedServices.includes('desktop'))
      || !allowedServices.every((s): s is string => typeof s === 'string' && services.has(s))) {
      throw httpError(400, 'Invalid device policy', 'invalid_policy');
    }
    const { previous, result } = db.transaction(() => {
      const previous = read(deviceId);
      if (previous.policyRevision !== expectedRevision) throw httpError(409, 'Device policy changed', 'stale_policy');
      const next = { access, allowedServices: [...new Set(allowedServices)].sort(), policyRevision: previous.policyRevision + 1 };
      save.run(deviceId, access, JSON.stringify(next.allowedServices), next.policyRevision);
      return { previous, result: next };
    });
    const prior = leases.get(deviceId);
    if (prior) for (const [service, lease] of prior) {
      const required = fleetOperations.get(service);
      if (required ? permits(result.access, required) : result.allowedServices.includes(service)) continue;
      prior.delete(service);
      lease.abort();
    }
    for (const listener of listeners) listener(deviceId, previous, result);
    return result;
  }

  const network: Network = {
    self,
    list: service => transport.list(service),
    syncService: transport.syncService?.bind(transport),
    trafficSample: transport.trafficSample?.bind(transport),
    request: (eligible, request, onRoute) => transport.request(eligible, request, onRoute),
    publish: (service, metadata, handler) => transport.publish(service, metadata, async (request, caller) => {
      const peer = caller.principal;
      if (closed || peer.issuerId !== self.issuerId || peer.accountId !== self.accountId ||
        peer.networkId !== self.networkId || peer.appId !== self.appId || !validId(peer.deviceId) || !validId(peer.instanceId)) {
        return Response.json({ code: 'forbidden' }, { status: 403 });
      }
      if (peer.deviceId === self.deviceId && peer.instanceId === self.instanceId) return handler(request, caller);
      let key = service === 'config-secret-grant' ? 'config' : service;
      if (service === 'fleet') {
        key = /^\/api\/yuri\/host\/([a-z]+)$/.exec(new URL(request.url).pathname)?.[1] ?? '';
        const required = fleetOperations.get(key);
        if (!required || !hostAccess || !permits(await hostAccess(), required) || closed || !permits(read(peer.deviceId).access, required)) {
          return Response.json({ code: 'forbidden' }, { status: 403 });
        }
      } else {
        const grant = read(peer.deviceId);
        if (!grant.allowedServices.includes(key) || (key === 'catalog' && grant.policyRevision === 0 &&
          !['/page', '/watch', '/lookup', '/tasks'].includes(new URL(request.url).pathname))) {
          return Response.json({ code: 'forbidden' }, { status: 403 });
        }
      }
      let device = leases.get(peer.deviceId);
      if (!device) {
        device = new Map();
        leases.set(peer.deviceId, device);
      }
      let lease = device.get(key);
      if (!lease) {
        lease = new AbortController();
        device.set(key, lease);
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
  return { network, read, update, deviceProfile, updateProfile, onChange, close() {
    if (closed) return;
    closed = true;
    listeners.clear();
    for (const device of leases.values()) for (const lease of device.values()) lease.abort();
    leases.clear();
    db.close();
  } };
}
