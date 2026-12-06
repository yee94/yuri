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

export function sessionDraftHost(connection: Connection | null | undefined, hostID: string, remote?: RemoteRuntimeTarget) {
  return remote ? JSON.stringify(['remote-chat', hostID, connection?.transportID ?? null, connection?.authorizationID ?? null, remote.hubId, remote.hostId, remote.instanceId]) : hostID;
}

function assertRawResponse(result: RawNativeResponse): RawNativeResponse {
  if (!result || !Number.isInteger(result.status) || result.status < 100 || result.status > 599 || !Object.prototype.hasOwnProperty.call(result, 'body')) throw new Error('Invalid native response');
  return result;
}
/** Capture once at owner creation; every continuation keeps this same immutable lease. */
export function bindRawRequest(scope: RuntimeScope | null) {
  const expectedHost = runtimeScopeFrom(scope);
  return async (path: string, method = 'GET', body?: unknown): Promise<RawNativeResponse> => {
    const verb = method.toUpperCase();
    if (!/^[A-Z]+$/.test(verb)) throw new Error('invalid_http_method');
    if (verb !== 'GET' && !expectedHost) throw new Error('scope_required');
    const timeout = verb === 'POST' && (path === '/api/quota/magpie/refresh' || path.startsWith('/api/quota/magpie/refresh?')) ? 45_000 : undefined;
    return assertRawResponse(await native<RawNativeResponse>(
      'runtime.request',
      { path, method: verb, ...(body === undefined ? {} : { body }), ...(expectedHost ? { expectedHost } : {}) },
      timeout === undefined ? undefined : { timeout },
    ));
  };
}
export function bindRequest(scope: RuntimeScope | null) {
  const raw = bindRawRequest(scope);
  return async (path: string, method = 'GET', body?: unknown): Promise<unknown> => responseBody(await raw(path, method, body));
}

export function bindRemoteRawRequest(scope: RuntimeScope | null, target: RemoteRuntimeTarget) {
  const expectedHost = runtimeScopeFrom(scope);
  const { hubId, hostId, instanceId, scopeGeneration } = target;
  const remoteTarget = Object.freeze({ hubId, hostId, instanceId, ...(scopeGeneration === undefined ? {} : { scopeGeneration }) });
  return async (path: string, method = 'GET', body?: unknown): Promise<RawNativeResponse> => {
    if (!expectedHost) throw new Error('scope_required');
    return assertRawResponse(await native<RawNativeResponse>('runtime.remoteRequest', {
      expectedHost, remoteTarget, path, method: method.toUpperCase(), ...(body === undefined ? {} : { body }),
    }));
  };
}

export function bindRemoteRequest(scope: RuntimeScope | null, target: RemoteRuntimeTarget) {
  const raw = bindRemoteRawRequest(scope, target);
  return async (path: string, method = 'GET', body?: unknown): Promise<unknown> => responseBody(await raw(path, method, body));
}

export type RemoteRuntimeEvent = { generation: string; directory?: string; payload: Record<string, unknown> };
type RemoteEventObserver = {
  onEvent: (event: RemoteRuntimeEvent) => void;
  onConnected?: () => void;
  onDisconnected?: (reason?: string) => void;
  onHostStatus?: (host: Record<string, unknown>) => void;
};
type RemoteFeedObserver = { target: RemoteRuntimeTarget; callbacks: RemoteEventObserver; retired: boolean; ready: boolean };
type RemoteEventFeed = {
  connected: boolean;
  hosts: Map<string, Record<string, unknown>>;
  observers: Set<RemoteFeedObserver>;
  catalogObservers: Set<() => void>;
  stop: () => void;
};
const remoteFeeds = new Map<string, RemoteEventFeed>();
let remoteStreamSequence = 0;

function updateRemoteObserver(feed: RemoteEventFeed, observer: RemoteFeedObserver) {
  if (!feed.connected || observer.retired || observer.ready) return;
  const target = observer.target;
  const host = feed.hosts.get(target.hostId);
  if (!host || host.available === false || host.instanceId !== target.instanceId || host.scopeGeneration !== target.scopeGeneration) {
    observer.retired = true;
    observer.callbacks.onDisconnected?.('stale_host');
    return;
  }
  observer.ready = true;
  observer.callbacks.onHostStatus?.(host);
  observer.callbacks.onConnected?.();
}

/** A single authenticated Hub feed for all active remote owners on its native lease. */
export function observeRemoteEvents(scope: RuntimeScope, target: RemoteRuntimeTarget, callbacks: RemoteEventObserver): () => void {
  return retainRemoteFeed(scope, target.hubId, { target: Object.freeze({ ...target }), callbacks, retired: false, ready: false });
}

export function observeRemoteCatalog(scope: RuntimeScope, hubId: string, invalidate: () => void): () => void {
  return retainRemoteFeed(scope, hubId, invalidate);
}

function retainRemoteFeed(scope: RuntimeScope, hubId: string, observer: RemoteFeedObserver | (() => void)): () => void {
  const expectedHost = runtimeScopeFrom(scope);
  if (!expectedHost) throw new Error('scope_required');
  const identity = JSON.stringify([expectedHost.hostID, expectedHost.lease, hubId]);
  let feed = remoteFeeds.get(identity);
  if (!feed) {
    const key = `remote-global:${Date.now()}-${++remoteStreamSequence}`;
    const active: RemoteEventFeed = { connected: false, hosts: new Map(), observers: new Set(), catalogObservers: new Set(), stop: () => {} };
    const invalidateCatalog = () => { for (const invalidate of active.catalogObservers) invalidate(); };
    let connectionEpoch = 0;
    let catalogRetry: ReturnType<typeof setTimeout> | undefined;
    const catalogRequest = bindRequest(expectedHost);
    const retiredScopes = new Map<string, Set<string>>();
    const retiredWireGenerations = new Map<string, Set<string>>();
    const rememberRetired = (history: Map<string, Set<string>>, hostId: string, value: unknown) => {
      if (typeof value !== 'string') return;
      const retired = history.get(hostId) ?? new Set<string>();
      retired.add(value);
      if (retired.size > 16) retired.delete(retired.values().next().value!);
      history.set(hostId, retired);
    };
    const matches = (event: Record<string, unknown>) => {
      if (event.key !== key || remoteFeeds.get(identity) !== active) return false;
      try { return sameRuntimeScope(runtimeScopeFrom(event.expectedHost), expectedHost); }
      catch { return false; }
    };
    const clearCatalogRetry = () => {
      if (catalogRetry !== undefined) clearTimeout(catalogRetry);
      catalogRetry = undefined;
    };
    const disconnected = (reason?: string) => {
      clearCatalogRetry();
      connectionEpoch++;
      active.connected = false;
      active.hosts.clear();
      for (const observer of active.observers) {
        observer.ready = false;
        if (!observer.retired) observer.callbacks.onDisconnected?.(reason);
      }
      invalidateCatalog();
    };
    const loadCatalog = (epoch: number, delay: number) => {
      void catalogRequest('/api/hosts').then(value => {
        if (remoteFeeds.get(identity) !== active || epoch !== connectionEpoch) return;
        const catalog = record(value);
        if (catalog.supported !== true || catalog.hubId !== hubId || !Array.isArray(catalog.hosts)) {
          disconnected('remote_hub_mismatch');
          return;
        }
        for (const entry of catalog.hosts) {
          const host = record(entry);
          if (typeof host.id === 'string' && !active.hosts.has(host.id)) active.hosts.set(host.id, host);
        }
        active.connected = true;
        for (const observer of active.observers) updateRemoteObserver(active, observer);
        invalidateCatalog();
      }, (error: unknown) => {
        if (remoteFeeds.get(identity) !== active || epoch !== connectionEpoch) return;
        const status = record(error).status;
        if (status === 401 || status === 403) { disconnected('unauthorized'); return; }
        if (delay === 1000) for (const { callbacks, retired } of active.observers) {
          if (!retired) callbacks.onDisconnected?.('catalog_failed');
        }
        if (remoteFeeds.get(identity) !== active || epoch !== connectionEpoch) return;
        catalogRetry = setTimeout(() => loadCatalog(epoch, Math.min(delay * 2, 30000)), delay);
      });
    };
    const offEvent = host.on('runtime.event', value => {
      const event = record(value);
      if (!matches(event)) return;
      if (event.type === 'reconnected') {
        clearCatalogRetry();
        active.connected = false;
        active.hosts.clear();
        for (const observer of active.observers) observer.ready = false;
        loadCatalog(++connectionEpoch, 1000);
        return;
      }
      if (typeof event.data !== 'string') return;
      let wire: Record<string, unknown>;
      try { wire = record(JSON.parse(event.data)); } catch { return; }
      const tip = record(wire.payload ?? wire);
      const properties = record(tip.properties);
      if (tip.type === 'yuri:project-order-changed' && properties.hostId === undefined) {
        if (active.connected && (properties.hubId === undefined || properties.hubId === hubId)) invalidateCatalog();
        return;
      }
      if (properties.hubId !== hubId || typeof properties.hostId !== 'string') return;
      const hostId = properties.hostId;
      if (tip.type === 'yuri:host-status') {
        const host = record(properties.host);
        if (host.id !== hostId
          || (typeof host.scopeGeneration === 'string' && retiredScopes.get(hostId)?.has(host.scopeGeneration))
          || (typeof host.generation === 'string' && retiredWireGenerations.get(hostId)?.has(host.generation))) return;
        const previous = active.hosts.get(hostId);
        if (previous?.scopeGeneration && !host.scopeGeneration && host.available !== false) return;
        if (previous?.scopeGeneration !== host.scopeGeneration) rememberRetired(retiredScopes, hostId, previous?.scopeGeneration);
        if (previous?.generation !== host.generation) rememberRetired(retiredWireGenerations, hostId, previous?.generation);
        active.hosts.set(hostId, host);
        if (active.connected) invalidateCatalog();
        for (const observer of active.observers) {
          if (observer.target.hostId !== hostId || !observer.ready || observer.retired) continue;
          observer.callbacks.onHostStatus?.(host);
          const legacyChanged = !observer.target.scopeGeneration && previous && (previous.generation !== host.generation
            || previous.state !== host.state || previous.lastConnectedAt !== host.lastConnectedAt);
          if (host.available === false || host.instanceId !== observer.target.instanceId
            || host.scopeGeneration !== observer.target.scopeGeneration || legacyChanged) {
            observer.ready = false;
            observer.retired = true;
            observer.callbacks.onDisconnected?.('stale_host');
          }
        }
        return;
      }
      if (tip.type !== 'yuri:host-event' || !active.connected) return;
      if (typeof properties.generation !== 'string' || !properties.generation) return;
      if (retiredWireGenerations.get(hostId)?.has(properties.generation)) return;
      const host = active.hosts.get(hostId);
      if (host?.available === false || (host?.generation !== undefined && host.generation !== properties.generation)
          || (host?.scopeGeneration && host.generation === undefined)) return;
      const payload = record(properties.payload);
      if (typeof payload.type !== 'string') return;
      if (active.catalogObservers.size && /^(session\.(created|updated|deleted|renamed|moved|status|idle|error|execution\.(started|succeeded|failed|interrupted))|yuri:session-((index|unread|folders|order)-changed|status|activity|metadata)|yuri:project.*|yuri:worktree-topology-changed)$/.test(payload.type.replace(/\.\d+$/, ''))) {
        invalidateCatalog();
      }
      for (const observer of active.observers) {
        if (!observer.ready || observer.target.hostId !== hostId) continue;
        observer.callbacks.onEvent({ generation: properties.generation, payload,
          ...(typeof properties.directory === 'string' ? { directory: properties.directory } : {}) });
      }
    });
    const offDisconnected = host.on('runtime.disconnected', value => {
      const event = record(value);
      if (matches(event)) disconnected(typeof event.reason === 'string' ? event.reason : undefined);
    });
    remoteFeeds.set(identity, active);
    feed = active;
    const started = native('runtime.stream', { expectedHost, key, path: '/api/global/event' });
    void started.catch(() => { if (remoteFeeds.get(identity) === active) disconnected('stream_failed'); });
    active.stop = () => {
      clearCatalogRetry();
      offEvent(); offDisconnected();
      // Stop after admission settles so disposal can also cancel a queued start.
      void started.then(() => native('runtime.stop', { key, expectedHost })).catch(() => {});
    };
  }
  const active = feed;
  if (typeof observer === 'function') active.catalogObservers.add(observer);
  else {
    active.observers.add(observer);
    if (active.connected) void Promise.resolve().then(() => {
      if (active.observers.has(observer)) updateRemoteObserver(active, observer);
    });
  }
  return () => {
    const removed = typeof observer === 'function' ? active.catalogObservers.delete(observer) : active.observers.delete(observer);
    if (!removed || active.observers.size || active.catalogObservers.size) return;
    remoteFeeds.delete(identity);
    active.stop();
  };
}

function responseBody(result: RawNativeResponse): unknown {
  if (result.status < 200 || result.status >= 300) {
    const body = record(result.body);
    const error = new Error(`HTTP ${result.status}: ${String(body.message || body.error || '')}`) as Error & { status: number; code?: string };
    error.status = result.status;
    if (typeof body.code === 'string') error.code = body.code;
    throw error;
  }
  return result.body;
}
/** Legacy unbound reads only. Never infer current write authority here. */
export const request = bindRequest(null);
export type ConnectionSnapshot = { connections: Connection[]; selected: string | null; runtimeScope: RuntimeScope | null };
export function connectionSnapshotFrom(value: unknown): ConnectionSnapshot {
  const fields = record(value);
  if (!Array.isArray(fields.connections) || !(fields.selected === null || typeof fields.selected === 'string')) throw new Error('Invalid connection snapshot');
  const entries = fields.connections.map(entry => {
    const connection = record(entry);
    if (typeof connection.id !== 'string' || !connection.id || typeof connection.url !== 'string' || !connection.url) throw new Error('Invalid connection snapshot');
    if (connection.authorizationID !== undefined && (typeof connection.authorizationID !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(connection.authorizationID))) throw new Error('Invalid connection authorization');
    if (connection.transportID !== undefined && (typeof connection.transportID !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(connection.transportID))) throw new Error('Invalid connection transport identity');
    return connection as Connection;
  });
  if (fields.selected !== null && !entries.some(entry => entry.id === fields.selected)) throw new Error('Invalid connection selection');
  const runtimeScope = runtimeScopeFrom(fields.runtimeScope);
  if (runtimeScope && runtimeScope.hostID !== fields.selected) throw new Error('Invalid connection runtime scope');
  return { connections: entries, selected: fields.selected, runtimeScope };
}
export const connections = async (): Promise<ConnectionSnapshot> => connectionSnapshotFrom(await native('connection.list'));
export const query = (directory: string) => `directory=${encodeURIComponent(directory)}`;
export const sessionPath = (sessionID: string, suffix: string) => `/api/session/${encodeURIComponent(sessionID)}/${suffix}`;
export const assistantPath = (assistantID: string, suffix: string) => `/api/yuri/assistants/${encodeURIComponent(assistantID)}/${suffix}`;
