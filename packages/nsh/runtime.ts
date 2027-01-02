import { host } from 'nsh';
import { record, type Connection } from './model';
import { runtimeScopeFrom, sameRuntimeScope, type RemoteRuntimeTarget, type RuntimeScope } from './runtime-scope';
export type { RemoteRuntimeTarget } from './runtime-scope';

export async function native<T>(name: string, body: Record<string, unknown> = {}, options?: { timeout: number }): Promise<T> {
  if (!host.available()) throw new Error('This build requires the Yuri native host');
  return await (options ? host.call(name, body, options) : host.call(name, body)) as T;
}
/**
 * SDK gap: NSH cannot bundle the OpenCode SDK. This narrow native boundary keeps
 * the same official v2 shallow-proxy method/path/query/JSON wire as UI sync APIs.
 * The native host owns credentials, Authorization, JSON headers and connection fencing; no
 * credential or endpoint is cached by the JS request layer.
 */
export type RawNativeResponse = { status: number; body: unknown };
export type NativeMessageStreamTransport = 'auto' | 'ws' | 'sse';
export const sessionDraftHost = (connection: Connection | null | undefined, hostID: string, remote?: RemoteRuntimeTarget) =>
  remote ? JSON.stringify(['remote-chat', hostID, connection?.transportID ?? null, connection?.authorizationID ?? null, remote.hubId, remote.hostId, remote.instanceId]) : hostID;

async function callRaw(name: string, payload: Record<string, unknown>, timeout?: number): Promise<RawNativeResponse> {
  const r = await native<RawNativeResponse>(name, payload, timeout === undefined ? undefined : { timeout });
  if (!r || !Number.isInteger(r.status) || r.status < 100 || r.status > 599 || !Object.prototype.hasOwnProperty.call(r, 'body')) throw new Error('Invalid native response');
  return r;
}
const unwrapRaw = (raw: (path: string, method?: string, body?: unknown) => Promise<RawNativeResponse>) => async (path: string, method = 'GET', body?: unknown): Promise<unknown> => {
  const r = await raw(path, method, body);
  if (r.status >= 200 && r.status < 300) return r.body;
  const b = record(r.body);
  const code = b.code ?? record(b.error).code;
  throw Object.assign(new Error(`HTTP ${r.status}: ${String(b.message || b.error || '')}`), { status: r.status, ...(typeof code === 'string' ? { code } : {}) });
};

const COALESCEABLE_READ_PREFIXES = [
  '/api/config/catalog/providers',
  '/api/agent',
  '/api/session/active',
  '/api/config/settings',
  '/api/git/status',
  '/api/yuri/assistants/snapshot',
  '/api/hosts',
  '/summaries',
  '/api/yuri/session-index',
  '/api/yuri/session-unread',
  '/api/session-folders/order',
];
const inFlightSafeReads = new Map<string, Promise<RawNativeResponse>>();
const isSessionGenerate = (path: string, method: string) => method === 'POST' &&
  (path === '/api/yuri/swarm/catalog/session/generate' || /^\/api\/session\/[^/?]+\/generate(?:\?|$)/.test(path));

function isCoalesceableReadPath(path: string): boolean {
  const q = path.indexOf('?');
  const pathname = q >= 0 ? path.slice(0, q) : path;
  return COALESCEABLE_READ_PREFIXES.includes(pathname);
}

function readPrefix(scope: RuntimeScope, target?: RemoteRuntimeTarget) {
  const host = `${scope.hostID}\0${scope.lease}\0`;
  return target ? `remote\0${host}${target.hubId}\0${target.hostId}\0${target.instanceId}\0${target.scopeGeneration ?? ''}\0` : host;
}

/** Existing callers still finish. Later status checks must not join a pre-event snapshot. */
export function invalidateActiveSessionRead(scope: RuntimeScope | null, target?: RemoteRuntimeTarget) {
  if (scope && inFlightSafeReads.size) inFlightSafeReads.delete(`${readPrefix(scope, target)}/api/session/active`);
}

/** Capture once at owner creation; every continuation keeps this same immutable lease. */
export function bindRawRequest(scope: RuntimeScope | null) {
  const expectedHost = runtimeScopeFrom(scope);
  return async (path: string, method = 'GET', body?: unknown): Promise<RawNativeResponse> => {
    const verb = method.toUpperCase();
    if (!/^[A-Z]+$/.test(verb)) throw new Error('invalid_http_method');
    if (verb !== 'GET' && !expectedHost) throw new Error('scope_required');
    let timeout: number | undefined;
    if (verb === 'POST') {
      if (isSessionGenerate(path, verb)) timeout = 0;
      else if (path === '/api/quota/magpie/refresh' || path.startsWith('/api/quota/magpie/refresh?')) timeout = 45_000;
    }
    if (verb === 'GET' && expectedHost && body === undefined && isCoalesceableReadPath(path)) {
      const key = readPrefix(expectedHost) + path;
      const existing = inFlightSafeReads.get(key);
      if (existing) return existing;
      const flight = callRaw('runtime.request', { path, method: verb, expectedHost }, timeout);
      const clear = () => { if (inFlightSafeReads.get(key) === flight) inFlightSafeReads.delete(key); };
      void flight.then(clear, clear);
      inFlightSafeReads.set(key, flight);
      return flight;
    }
    return callRaw('runtime.request', { path, method: verb, ...(body === undefined ? {} : { body }), ...(expectedHost ? { expectedHost } : {}) }, timeout);
  };
}
export const bindRequest = (scope: RuntimeScope | null) => unwrapRaw(bindRawRequest(scope));

export function bindRemoteRawRequest(scope: RuntimeScope | null, target: RemoteRuntimeTarget) {
  const expectedHost = runtimeScopeFrom(scope), { hubId, hostId, instanceId, scopeGeneration } = target;
  const remoteTarget = Object.freeze({ hubId, hostId, instanceId, ...(scopeGeneration === undefined ? {} : { scopeGeneration }) });
  const remotePrefix = expectedHost ? readPrefix(expectedHost, remoteTarget) : '';
  return async (path: string, method = 'GET', body?: unknown): Promise<RawNativeResponse> => {
    if (!expectedHost) throw new Error('scope_required');
    const verb = method.toUpperCase();
    if (verb === 'GET' && body === undefined && isCoalesceableReadPath(path)) {
      const key = `${remotePrefix}${path}`;
      const existing = inFlightSafeReads.get(key);
      if (existing) return existing;
      const flight = callRaw('runtime.remoteRequest', { expectedHost, remoteTarget, path, method: verb });
      const clear = () => { if (inFlightSafeReads.get(key) === flight) inFlightSafeReads.delete(key); };
      void flight.then(clear, clear);
      inFlightSafeReads.set(key, flight);
      return flight;
    }
    return callRaw('runtime.remoteRequest', { expectedHost, remoteTarget, path, method: verb, ...(body === undefined ? {} : { body }) }, isSessionGenerate(path, verb) ? 0 : undefined);
  };
}
export const bindRemoteRequest = (scope: RuntimeScope | null, target: RemoteRuntimeTarget) => unwrapRaw(bindRemoteRawRequest(scope, target));

export type RemoteRuntimeEvent = { generation: string; directory?: string; payload: Record<string, unknown> };
type RemoteEventObserver = { onEvent: (event: RemoteRuntimeEvent) => void; onConnected?: () => void; onDisconnected?: (reason?: string) => void; onHostStatus?: (host: Record<string, unknown>) => void };
type RemoteFeedObserver = { target: RemoteRuntimeTarget; callbacks: RemoteEventObserver; retired: boolean; ready: boolean };
type RemoteEventFeed = { connected: boolean; hosts: Map<string, Record<string, unknown>>; observers: Set<RemoteFeedObserver>; catalogObservers: Set<() => void>; stop: () => void };

const remoteFeeds = new Map<string, RemoteEventFeed>();
const REMOTE_CATALOG_EVENT = /^(session\.(created|updated|deleted|renamed|moved|status|idle|error|execution\.(started|succeeded|failed|interrupted))|yuri:session-((index|unread|folders|order)-changed|status|activity|metadata)|yuri:project.*|yuri:worktree-topology-changed)$/;
let remoteStreamSequence = 0;

const isHostTargetStale = (h: Record<string, unknown> | undefined, t: RemoteRuntimeTarget) => !h || h.available === false || h.instanceId !== t.instanceId || h.scopeGeneration !== t.scopeGeneration;
const retireObserver = (obs: RemoteFeedObserver, reason = 'stale_host') => { obs.ready = false; obs.retired = true; obs.callbacks.onDisconnected?.(reason); };
function updateRemoteObserver(feed: RemoteEventFeed, obs: RemoteFeedObserver) {
  if (!feed.connected || obs.retired || obs.ready) return;
  const item = feed.hosts.get(obs.target.hostId);
  if (isHostTargetStale(item, obs.target)) { retireObserver(obs); return; }
  obs.ready = true; obs.callbacks.onHostStatus?.(item!); obs.callbacks.onConnected?.();
}

/** A single authenticated Hub feed for all active remote owners on its native lease. */
export const observeRemoteEvents = (scope: RuntimeScope, target: RemoteRuntimeTarget, callbacks: RemoteEventObserver): (() => void) =>
  retainRemoteFeed(scope, target.hubId, { target: Object.freeze({ ...target }), callbacks, retired: false, ready: false });
export const observeRemoteCatalog = (scope: RuntimeScope, hubId: string, invalidate: () => void): (() => void) => retainRemoteFeed(scope, hubId, invalidate);

function retainRemoteFeed(scope: RuntimeScope, hubId: string, observer: RemoteFeedObserver | (() => void)): () => void {
  const expectedHost = runtimeScopeFrom(scope);
  if (!expectedHost) throw new Error('scope_required');
  const identity = JSON.stringify([expectedHost.hostID, expectedHost.lease, hubId]);
  let feed = remoteFeeds.get(identity);
  if (!feed) {
    const key = `remote-global:${Date.now()}-${++remoteStreamSequence}`, catalogRequest = bindRequest(expectedHost);
    const active: RemoteEventFeed = { connected: false, hosts: new Map(), observers: new Set(), catalogObservers: new Set(), stop: () => {} };
    const retired = new Map<string, Set<string>>();
    const hasRetired = (k: string, v: unknown) => typeof v === 'string' && retired.get(k)?.has(v) === true;
    const addRetired = (k: string, v: unknown) => { if (typeof v !== 'string') return; const s = retired.get(k) ?? (retired.set(k, new Set()), retired.get(k)!); s.add(v); if (s.size > 16) s.delete(s.values().next().value!); };
    const invalidateCatalog = () => active.catalogObservers.forEach(fn => fn());
    let connectionEpoch = 0, catalogRetry: ReturnType<typeof setTimeout> | undefined;
    const isCurrent = (epoch?: number) => remoteFeeds.get(identity) === active && (epoch === undefined || epoch === connectionEpoch);
    const clearCatalogRetry = () => { if (catalogRetry !== undefined) { clearTimeout(catalogRetry); catalogRetry = undefined; } };
    const matches = (e: Record<string, unknown>) => { try { return e.key === key && isCurrent() && sameRuntimeScope(runtimeScopeFrom(e.expectedHost), expectedHost); } catch { return false; } };
    const resetFeed = () => { clearCatalogRetry(); active.connected = false; active.hosts.clear(); active.observers.forEach(o => { o.ready = false; }); };
    const disconnected = (reason?: string) => { resetFeed(); connectionEpoch++; active.observers.forEach(o => { if (!o.retired) o.callbacks.onDisconnected?.(reason); }); invalidateCatalog(); };
    const loadCatalog = (epoch: number, delay: number) => {
      void catalogRequest('/api/hosts').then(value => {
        if (!isCurrent(epoch)) return;
        const catalog = record(value);
        if (catalog.supported !== true || catalog.hubId !== hubId || !Array.isArray(catalog.hosts)) { disconnected('remote_hub_mismatch'); return; }
        for (const entry of catalog.hosts) { const item = record(entry); if (typeof item.id === 'string' && !active.hosts.has(item.id)) active.hosts.set(item.id, item); }
        active.connected = true; active.observers.forEach(o => updateRemoteObserver(active, o)); invalidateCatalog();
      }, (error: unknown) => {
        if (!isCurrent(epoch)) return;
        const status = record(error).status;
        if (status === 401 || status === 403) { disconnected('unauthorized'); return; }
        if (delay === 1000) active.observers.forEach(o => { if (!o.retired) o.callbacks.onDisconnected?.('catalog_failed'); });
        if (isCurrent(epoch)) catalogRetry = setTimeout(() => loadCatalog(epoch, Math.min(delay * 2, 30000)), delay);
      });
    };
    const handleFrame = (event: Record<string, unknown>) => {
      if (!matches(event)) return;
      if (event.type === 'reconnected') { resetFeed(); loadCatalog(++connectionEpoch, 1000); return; }
      if (typeof event.data !== 'string') return;
      let wire: Record<string, unknown>; try { wire = record(JSON.parse(event.data)); } catch { return; }
      const tip = record(wire.payload ?? wire), props = record(tip.properties);
      if (tip.type === 'yuri:project-order-changed' && props.hostId === undefined) { if (active.connected && (props.hubId === undefined || props.hubId === hubId)) invalidateCatalog(); return; }
      if (props.hubId !== hubId || typeof props.hostId !== 'string') return;
      const hostId = props.hostId;
      if (tip.type === 'yuri:host-status') {
        const item = record(props.host), prev = active.hosts.get(hostId);
        if (item.id !== hostId || hasRetired(`s:${hostId}`, item.scopeGeneration) || hasRetired(`w:${hostId}`, item.generation) || prev?.scopeGeneration && !item.scopeGeneration && item.available !== false) return;
        if (prev?.scopeGeneration !== item.scopeGeneration) addRetired(`s:${hostId}`, prev?.scopeGeneration);
        if (prev?.generation !== item.generation) addRetired(`w:${hostId}`, prev?.generation);
        active.hosts.set(hostId, item); if (active.connected) invalidateCatalog();
        active.observers.forEach(obs => {
          if (obs.target.hostId !== hostId || !obs.ready || obs.retired) return;
          obs.callbacks.onHostStatus?.(item);
          if (isHostTargetStale(item, obs.target) || !obs.target.scopeGeneration && prev && (prev.generation !== item.generation || prev.state !== item.state || prev.lastConnectedAt !== item.lastConnectedAt)) retireObserver(obs);
        });
        return;
      }
      if (tip.type !== 'yuri:host-event' || !active.connected || typeof props.generation !== 'string' || !props.generation || hasRetired(`w:${hostId}`, props.generation)) return;
      const item = active.hosts.get(hostId), payload = record(props.payload);
      if (item?.available === false || item?.generation !== undefined && item.generation !== props.generation || item?.scopeGeneration && item.generation === undefined || typeof payload.type !== 'string') return;
      if (active.catalogObservers.size && REMOTE_CATALOG_EVENT.test(payload.type.replace(/\.\d+$/, ''))) invalidateCatalog();
      active.observers.forEach(obs => { if (obs.ready && obs.target.hostId === hostId) obs.callbacks.onEvent({ generation: props.generation as string, payload, ...(typeof props.directory === 'string' ? { directory: props.directory } : {}) }); });
    };
    const offEvent = host.on('runtime.event', value => handleFrame(record(value)));
    // Desktop batches SSE frames into `runtime.events` ({ items, key, expectedHost }).
    const offEvents = host.on('runtime.events', value => {
      const envelope = record(value);
      if (!Array.isArray(envelope.items)) return;
      for (const item of envelope.items) if (typeof item === 'string') handleFrame({ key: envelope.key, expectedHost: envelope.expectedHost, data: item });
    });
    const offDisconnected = host.on('runtime.disconnected', value => { const e = record(value); if (matches(e)) disconnected(typeof e.reason === 'string' ? e.reason : undefined); });
    remoteFeeds.set(identity, feed = active);
    const started = native('runtime.stream', { expectedHost, key, path: '/api/global/event' });
    void started.catch(() => { if (isCurrent()) disconnected('stream_failed'); });
    active.stop = () => {
      clearCatalogRetry(); offEvent(); offEvents(); offDisconnected();
      // Stop after admission settles so disposal can also cancel a queued start.
      void started.then(() => native('runtime.stop', { key, expectedHost })).catch(() => {});
    };
  }
  const active = feed;
  if (typeof observer === 'function') active.catalogObservers.add(observer);
  else { active.observers.add(observer); if (active.connected) void Promise.resolve().then(() => { if (active.observers.has(observer)) updateRemoteObserver(active, observer); }); }
  return () => {
    const removed = typeof observer === 'function' ? active.catalogObservers.delete(observer) : active.observers.delete(observer);
    if (removed && !active.observers.size && !active.catalogObservers.size) { remoteFeeds.delete(identity); active.stop(); }
  };
}

/** Legacy unbound reads only. Never infer current write authority here. */
export const request = bindRequest(null);
export type ConnectionSnapshot = { connections: Connection[]; selected: string | null; runtimeScope: RuntimeScope | null };
const isSafeToken = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);

export function connectionSnapshotFrom(value: unknown): ConnectionSnapshot {
  const f = record(value);
  if (!Array.isArray(f.connections) || !(f.selected === null || typeof f.selected === 'string')) throw new Error('Invalid connection snapshot');
  const entries = f.connections.map(entry => {
    const c = record(entry);
    if (typeof c.id !== 'string' || !c.id || typeof c.url !== 'string' || !c.url) throw new Error('Invalid connection snapshot');
    if (c.authorizationID !== undefined && !isSafeToken(c.authorizationID)) throw new Error('Invalid connection authorization');
    if (c.transportID !== undefined && !isSafeToken(c.transportID)) throw new Error('Invalid connection transport identity');
    return c as Connection;
  });
  if (f.selected !== null && !entries.some(e => e.id === f.selected)) throw new Error('Invalid connection selection');
  const runtimeScope = runtimeScopeFrom(f.runtimeScope);
  if (runtimeScope && runtimeScope.hostID !== f.selected) throw new Error('Invalid connection runtime scope');
  return { connections: entries, selected: f.selected, runtimeScope };
}
export const connections = async (): Promise<ConnectionSnapshot> => connectionSnapshotFrom(await native('connection.list'));
export const query = (directory: string) => `directory=${encodeURIComponent(directory)}`;
export const sessionPath = (sessionID: string, suffix: string) => `/api/session/${encodeURIComponent(sessionID)}/${suffix}`;
export const assistantPath = (assistantID: string, suffix: string) => `/api/yuri/assistants/${encodeURIComponent(assistantID)}/${suffix}`;
