import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import type { GuiPluginWireRequest } from './gui-plugin-transport';
import type { DesktopGuiWireResponse } from './desktop-state';

const DEFAULT_FRESH_TTL_MS = 30_000;
const MAX_HOSTS = 8;
const MAX_ENTRIES_PER_LEASE = 64;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const REVISION_RE = /^[a-f0-9]{64}$/;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function encodeUtf8Base64(text: string): string {
  const bytes = utf8Encoder.encode(text);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 12288) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 12288)));
  }
  return btoa(chunks.join(''));
}

export function decodeUtf8Base64(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return utf8Decoder.decode(bytes);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cacheableKind(wire: GuiPluginWireRequest): 'inventory' | 'bundle' | null {
  if (wire.method !== 'GET') return null;
  const pathname = wire.route.split('?', 1)[0];
  if (pathname === '/api/plugin') return 'inventory';
  if (pathname === '/api/plugin/gui') return 'bundle';
  return null;
}

function findHeader(
  headers: Readonly<Record<string, string>> | undefined,
  lowerName: string,
): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

function extractBundleCode(base64: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(decodeUtf8Base64(base64));
    if (!isRecord(parsed)) return undefined;
    const body = isRecord(parsed.location) && isRecord(parsed.data) ? parsed.data : parsed;
    return typeof body.code === 'string' && body.code.length > 0 ? body.code : undefined;
  } catch {
    return undefined;
  }
}

function spliceBundleCode(base64: string, code: string): string | null {
  try {
    const parsed: unknown = JSON.parse(decodeUtf8Base64(base64));
    if (!isRecord(parsed)) return null;
    if (isRecord(parsed.location) && isRecord(parsed.data)) {
      return encodeUtf8Base64(JSON.stringify({ ...parsed, data: { ...parsed.data, code } }));
    }
    return encodeUtf8Base64(JSON.stringify({ ...parsed, code }));
  } catch {
    return null;
  }
}

function replaceHeader(
  headers: Readonly<Record<string, string>> | undefined,
  lowerName: string,
  nextValue: string,
): Readonly<Record<string, string>> {
  const next: Record<string, string> = {};
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== lowerName) next[key] = value;
    }
  }
  next[lowerName] = nextValue;
  return next;
}

type CacheEntry = {
  response: DesktopGuiWireResponse;
  expiresAt: number;
  bytes: number;
  revisionToken?: string;
  code?: string;
};

type HostBucket = {
  lease: string;
  entries: Map<string, CacheEntry>;
};

export type DesktopGuiSwrEntry = Readonly<{
  status: number;
  contentType: string;
  body: string;
}>;

export type DesktopGuiSwrHit = DesktopGuiSwrEntry & Readonly<{
  state: 'fresh' | 'stale';
}>;

export type DesktopGuiSwrCache = Readonly<{
  read(scope: RuntimeScope, key: string): DesktopGuiSwrHit | null;
  write(scope: RuntimeScope, key: string, entry: DesktopGuiSwrEntry): boolean;
  purgeHost(hostID: string): void;
  clear(): void;
  stats(): Readonly<{ hosts: number; entries: number; bytes: number }>;
}>;

const DEFAULT_SWR_FRESH_TTL_MS = 15_000;
const DEFAULT_SWR_STALE_TTL_MS = 10 * 60_000;
const DEFAULT_SWR_MAX_ENTRIES_PER_LEASE = 128;
const DEFAULT_SWR_MAX_ENTRY_BYTES = 256 * 1024;
const DEFAULT_SWR_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

type SwrStoredEntry = {
  status: number;
  contentType: string;
  body: string;
  updatedAt: number;
  bytes: number;
};

type SwrHostBucket = {
  lease: string;
  entries: Map<string, SwrStoredEntry>;
};

/**
 * Lease-scoped, strictly in-memory client SWR cache for work-status plugin read-only GETs.
 * - Never persists responses or keys to disk; purged immediately on Host/lease switch.
 * - Only stores 200 OK entries within strict byte and entry bounds; never caches errors.
 */
export function createDesktopGuiSwrCache(options?: {
  freshTtlMs?: number;
  staleTtlMs?: number;
  now?: () => number;
  maxHosts?: number;
  maxEntriesPerLease?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}): DesktopGuiSwrCache {
  const freshTtlMs = options?.freshTtlMs ?? DEFAULT_SWR_FRESH_TTL_MS;
  const staleTtlMs = options?.staleTtlMs ?? DEFAULT_SWR_STALE_TTL_MS;
  const now = options?.now ?? Date.now;
  const maxHosts = options?.maxHosts ?? MAX_HOSTS;
  const maxEntriesPerLease = options?.maxEntriesPerLease ?? DEFAULT_SWR_MAX_ENTRIES_PER_LEASE;
  const maxEntryBytes = options?.maxEntryBytes ?? DEFAULT_SWR_MAX_ENTRY_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_SWR_MAX_TOTAL_BYTES;

  const hosts = new Map<string, SwrHostBucket>();
  let totalBytes = 0;

  const deleteHost = (hostID: string) => {
    const bucket = hosts.get(hostID);
    if (!bucket) return;
    for (const entry of bucket.entries.values()) totalBytes -= entry.bytes;
    hosts.delete(hostID);
  };

  const ensureBucket = (scope: RuntimeScope): SwrHostBucket => {
    const existing = hosts.get(scope.hostID);
    if (existing) {
      if (existing.lease !== scope.lease) {
        deleteHost(scope.hostID);
      } else {
        hosts.delete(scope.hostID);
        hosts.set(scope.hostID, existing);
        return existing;
      }
    }
    while (hosts.size >= maxHosts) {
      const oldest = hosts.keys().next().value;
      if (oldest === undefined) break;
      deleteHost(oldest);
    }
    const bucket: SwrHostBucket = { lease: scope.lease, entries: new Map() };
    hosts.set(scope.hostID, bucket);
    return bucket;
  };

  const evictIfNeeded = (bucket: SwrHostBucket, incomingBytes: number) => {
    while (bucket.entries.size >= maxEntriesPerLease) {
      const oldestKey = bucket.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = bucket.entries.get(oldestKey)!;
      bucket.entries.delete(oldestKey);
      totalBytes -= oldest.bytes;
    }
    while (totalBytes + incomingBytes > maxTotalBytes && hosts.size > 0) {
      let evicted = false;
      for (const [hostID, candidate] of hosts) {
        const oldestKey = candidate.entries.keys().next().value;
        if (oldestKey === undefined) {
          if (candidate !== bucket) hosts.delete(hostID);
          continue;
        }
        const oldest = candidate.entries.get(oldestKey)!;
        candidate.entries.delete(oldestKey);
        totalBytes -= oldest.bytes;
        if (candidate.entries.size === 0 && candidate !== bucket) hosts.delete(hostID);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  };

  return {
    read(rawScope, key) {
      const scope = runtimeScopeFrom(rawScope);
      if (!scope || !key || key.length > 1024) return null;
      const bucket = hosts.get(scope.hostID);
      if (!bucket || bucket.lease !== scope.lease) return null;
      const entry = bucket.entries.get(key);
      if (!entry) return null;
      const age = now() - entry.updatedAt;
      if (age < 0 || age >= staleTtlMs) {
        bucket.entries.delete(key);
        totalBytes -= entry.bytes;
        return null;
      }
      // Refresh LRU position on hit.
      bucket.entries.delete(key);
      bucket.entries.set(key, entry);
      return {
        state: age < freshTtlMs ? 'fresh' : 'stale',
        status: entry.status,
        contentType: entry.contentType,
        body: entry.body,
      };
    },

    write(rawScope, key, entry) {
      const scope = runtimeScopeFrom(rawScope);
      if (!scope || !key || key.length > 1024 || entry.status !== 200) return false;
      if (entry.contentType.length > 256) return false;
      const bytes = (key.length + entry.contentType.length + entry.body.length) * 2;
      if (bytes > maxEntryBytes * 2 || entry.body.length > maxEntryBytes || bytes > maxTotalBytes) {
        return false;
      }
      const bucket = ensureBucket(scope);
      const prev = bucket.entries.get(key);
      if (prev) {
        totalBytes -= prev.bytes;
        bucket.entries.delete(key);
      }
      evictIfNeeded(bucket, bytes);
      bucket.entries.set(key, {
        status: entry.status,
        contentType: entry.contentType,
        body: entry.body,
        updatedAt: now(),
        bytes,
      });
      totalBytes += bytes;
      return true;
    },

    purgeHost(hostID) {
      deleteHost(hostID);
    },

    clear() {
      hosts.clear();
      totalBytes = 0;
    },

    stats() {
      let entries = 0;
      for (const bucket of hosts.values()) entries += bucket.entries.size;
      return { hosts: hosts.size, entries, bytes: totalBytes };
    },
  };
}

export type DesktopGuiWireCache = Readonly<{
  request(
    wire: GuiPluginWireRequest,
    scope: RuntimeScope,
    send: (wire: GuiPluginWireRequest, scope: RuntimeScope) => Promise<DesktopGuiWireResponse>,
  ): Promise<DesktopGuiWireResponse>;
  invalidateFreshness(scope: RuntimeScope): void;
  purgeHost(hostID: string): void;
  clear(): void;
  stats(): Readonly<{ hosts: number; entries: number; bytes: number }>;
}>;

/**
 * Lease-scoped, strictly in-memory cache for desktop GUI plugin inventory & bundles.
 * - Never persists bundle `options` or code to disk.
 * - Deduplicates concurrent identical GETs within the same Host lease.
 * - Reuses verified code across TTL expiry via `X-Yuri-Gui-Revision` while preserving
 *   authoritative fresh `options` and failing truthfully on upstream errors.
 */
export function createDesktopGuiWireCache(options?: {
  ttlMs?: number;
  now?: () => number;
  maxHosts?: number;
  maxEntriesPerLease?: number;
  maxTotalBytes?: number;
  onBundleRevisionChanged?: (scope: RuntimeScope, route: string) => void;
}): DesktopGuiWireCache {
  const ttlMs = options?.ttlMs ?? DEFAULT_FRESH_TTL_MS;
  const now = options?.now ?? Date.now;
  const maxHosts = options?.maxHosts ?? MAX_HOSTS;
  const maxEntriesPerLease = options?.maxEntriesPerLease ?? MAX_ENTRIES_PER_LEASE;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const onBundleRevisionChanged = options?.onBundleRevisionChanged;

  const hosts = new Map<string, HostBucket>();
  const inflight = new Map<string, Promise<DesktopGuiWireResponse>>();
  let totalBytes = 0;

  const entrySize = (res: DesktopGuiWireResponse, code?: string) =>
    res.base64.length + (code ? code.length : 0);

  const deleteHost = (hostID: string) => {
    const existing = hosts.get(hostID);
    if (!existing) return;
    for (const entry of existing.entries.values()) totalBytes -= entry.bytes;
    hosts.delete(hostID);
    const prefix = `${hostID}\0`;
    for (const key of inflight.keys()) {
      if (key.startsWith(prefix)) inflight.delete(key);
    }
  };

  const ensureBucket = (scope: RuntimeScope): HostBucket => {
    const existing = hosts.get(scope.hostID);
    if (existing) {
      if (existing.lease === scope.lease) {
        // Refresh LRU order
        hosts.delete(scope.hostID);
        hosts.set(scope.hostID, existing);
        return existing;
      }
      deleteHost(scope.hostID);
    }
    while (hosts.size >= maxHosts) {
      const oldestHost = hosts.keys().next().value;
      if (oldestHost === undefined) break;
      deleteHost(oldestHost);
    }
    const bucket: HostBucket = { lease: scope.lease, entries: new Map() };
    hosts.set(scope.hostID, bucket);
    return bucket;
  };

  const evictIfNeeded = (bucket: HostBucket, incomingBytes: number) => {
    while (bucket.entries.size >= maxEntriesPerLease) {
      const oldestRoute = bucket.entries.keys().next().value;
      if (oldestRoute === undefined) break;
      const removed = bucket.entries.get(oldestRoute);
      if (removed) totalBytes -= removed.bytes;
      bucket.entries.delete(oldestRoute);
    }
    while (totalBytes + incomingBytes > maxTotalBytes && hosts.size > 0) {
      let evicted = false;
      for (const [hostID, candidate] of hosts) {
        const oldestRoute = candidate.entries.keys().next().value;
        if (oldestRoute !== undefined) {
          const removed = candidate.entries.get(oldestRoute);
          if (removed) totalBytes -= removed.bytes;
          candidate.entries.delete(oldestRoute);
          if (candidate.entries.size === 0 && candidate !== bucket) hosts.delete(hostID);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  };

  const putEntry = (scope: RuntimeScope, route: string, next: CacheEntry) => {
    if (next.bytes > maxTotalBytes) return;
    const bucket = ensureBucket(scope);
    const prev = bucket.entries.get(route);
    if (prev) {
      totalBytes -= prev.bytes;
      bucket.entries.delete(route);
    }
    evictIfNeeded(bucket, next.bytes);
    bucket.entries.set(route, next);
    totalBytes += next.bytes;
  };

  return {
    async request(wire, rawScope, send) {
      const scope = runtimeScopeFrom(rawScope);
      const kind = scope ? cacheableKind(wire) : null;
      if (!scope || !kind) {
        return send(wire, rawScope);
      }

      const bucket = hosts.get(scope.hostID);
      const existing = bucket && bucket.lease === scope.lease ? bucket.entries.get(wire.route) : undefined;
      if (existing && now() < existing.expiresAt) {
        return existing.response;
      }

      const flightKey = `${scope.hostID}\0${scope.lease}\0${wire.route}`;
      const pending = inflight.get(flightKey);
      if (pending) return pending;

      const task = (async (): Promise<DesktopGuiWireResponse> => {
        const canRevalidate =
          kind === 'bundle' &&
          !!existing?.revisionToken &&
          REVISION_RE.test(existing.revisionToken) &&
          typeof existing.code === 'string' &&
          existing.code.length > 0;

        const outboundWire: GuiPluginWireRequest = canRevalidate
          ? {
              ...wire,
              headers: {
                ...wire.headers,
                'x-yuri-gui-revision': existing.revisionToken!,
              },
            }
          : wire;

        const res = await send(outboundWire, scope);
        if (res.status !== 200) {
          // Never mask upstream failures with stale cached responses.
          return res;
        }

        let resolved: DesktopGuiWireResponse = res;
        let revisionToken = existing?.revisionToken;
        let code = existing?.code;

        if (kind === 'bundle') {
          const respRev = findHeader(res.headers, 'x-yuri-gui-revision');
          const respCodeState = findHeader(res.headers, 'x-yuri-gui-code');
          if (
            canRevalidate &&
            respCodeState === 'cached' &&
            respRev === existing!.revisionToken &&
            existing!.code
          ) {
            const spliced = spliceBundleCode(res.base64, existing!.code);
            if (!spliced) {
              // Malformed cached envelope: retry once without revision header for an authoritative full body.
              const fullRes = await send(wire, scope);
              if (fullRes.status !== 200) return fullRes;
              resolved = fullRes;
              const fullRev = findHeader(fullRes.headers, 'x-yuri-gui-revision');
              revisionToken = fullRev && REVISION_RE.test(fullRev) ? fullRev : undefined;
              code = revisionToken ? extractBundleCode(fullRes.base64) : undefined;
            } else {
              resolved = {
                ...res,
                base64: spliced,
                headers: replaceHeader(res.headers, 'x-yuri-gui-code', 'full'),
              };
            }
          } else {
            revisionToken = respRev && REVISION_RE.test(respRev) ? respRev : undefined;
            code = revisionToken ? extractBundleCode(res.base64) : undefined;
          }
        }

        const prevRevisionToken = existing?.revisionToken;
        const bytes = entrySize(resolved, code);
        putEntry(scope, wire.route, {
          response: resolved,
          expiresAt: now() + ttlMs,
          bytes,
          revisionToken,
          code,
        });
        if (
          kind === 'bundle' &&
          prevRevisionToken &&
          revisionToken &&
          prevRevisionToken !== revisionToken
        ) {
          onBundleRevisionChanged?.(scope, wire.route);
        }
        return resolved;
      })();

      inflight.set(flightKey, task);
      try {
        return await task;
      } finally {
        if (inflight.get(flightKey) === task) {
          inflight.delete(flightKey);
        }
      }
    },

    invalidateFreshness(rawScope) {
      const scope = runtimeScopeFrom(rawScope);
      if (!scope) return;
      const bucket = hosts.get(scope.hostID);
      if (!bucket || bucket.lease !== scope.lease) return;
      for (const entry of bucket.entries.values()) {
        entry.expiresAt = 0;
      }
    },

    purgeHost(hostID) {
      deleteHost(hostID);
    },

    clear() {
      hosts.clear();
      inflight.clear();
      totalBytes = 0;
    },

    stats() {
      let entries = 0;
      for (const bucket of hosts.values()) entries += bucket.entries.size;
      return { hosts: hosts.size, entries, bytes: totalBytes };
    },
  };
}

export type DesktopGuiWorkStatusHeightKey = Readonly<{
  directory: string;
  sessionId: string;
  pluginIdsKey: string;
  placement: string;
}>;

export type DesktopGuiWorkStatusHeightCache = Readonly<{
  read(scope: RuntimeScope, key: DesktopGuiWorkStatusHeightKey): number;
  write(scope: RuntimeScope, key: DesktopGuiWorkStatusHeightKey, height: number): void;
  purgeHost(hostID: string): void;
  clear(): void;
}>;

const DEFAULT_HEIGHT_MAX_SESSIONS = 128;
const DEFAULT_HEIGHT_MAX_FALLBACKS = 32;
const MAX_WORK_STATUS_HEIGHT_PX = 2000;

type HeightHostBucket = {
  lease: string;
  sessions: Map<string, number>;
  fallbacks: Map<string, number>;
};

/**
 * Lease-scoped in-memory height cache for desktop work-status GUI surfaces so cold-mounted
 * sessions reserve the plugin slot height on frame 0 instead of collapsing rows below it.
 */
export function createDesktopGuiWorkStatusHeightCache(options: {
  maxHosts?: number;
  maxSessionsPerLease?: number;
  maxFallbacksPerLease?: number;
} = {}): DesktopGuiWorkStatusHeightCache {
  const maxHosts = options.maxHosts ?? MAX_HOSTS;
  const maxSessions = options.maxSessionsPerLease ?? DEFAULT_HEIGHT_MAX_SESSIONS;
  const maxFallbacks = options.maxFallbacksPerLease ?? DEFAULT_HEIGHT_MAX_FALLBACKS;
  const hosts = new Map<string, HeightHostBucket>();

  const sessionKeyOf = (key: DesktopGuiWorkStatusHeightKey) =>
    `${key.directory}\0${key.sessionId}\0${key.pluginIdsKey}\0${key.placement}`;
  const fallbackKeyOf = (key: DesktopGuiWorkStatusHeightKey) =>
    `${key.pluginIdsKey}\0${key.placement}`;

  const touchMap = <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  const ensureBucket = (scope: RuntimeScope): HeightHostBucket => {
    const existing = hosts.get(scope.hostID);
    if (existing && existing.lease === scope.lease) {
      hosts.delete(scope.hostID);
      hosts.set(scope.hostID, existing);
      return existing;
    }
    hosts.delete(scope.hostID);
    const created: HeightHostBucket = {
      lease: scope.lease,
      sessions: new Map(),
      fallbacks: new Map(),
    };
    hosts.set(scope.hostID, created);
    while (hosts.size > maxHosts) {
      const oldest = hosts.keys().next().value;
      if (oldest === undefined) break;
      hosts.delete(oldest);
    }
    return created;
  };

  return {
    read(rawScope, key) {
      const scope = runtimeScopeFrom(rawScope);
      if (!scope) return 0;
      const bucket = hosts.get(scope.hostID);
      if (!bucket || bucket.lease !== scope.lease) return 0;
      if (key.sessionId) {
        const sk = sessionKeyOf(key);
        const exact = bucket.sessions.get(sk);
        if (exact !== undefined) {
          touchMap(bucket.sessions, sk, exact, maxSessions);
          return exact;
        }
      }
      const fk = fallbackKeyOf(key);
      const fallback = bucket.fallbacks.get(fk);
      if (fallback !== undefined) {
        touchMap(bucket.fallbacks, fk, fallback, maxFallbacks);
        return fallback;
      }
      return 0;
    },

    write(rawScope, key, height) {
      const scope = runtimeScopeFrom(rawScope);
      if (!scope) return;
      const clamped = Number.isFinite(height) && height > 0
        ? Math.min(MAX_WORK_STATUS_HEIGHT_PX, Math.round(height))
        : 0;
      const bucket = ensureBucket(scope);
      if (key.sessionId) {
        touchMap(bucket.sessions, sessionKeyOf(key), clamped, maxSessions);
      }
      if (clamped > 0) {
        touchMap(bucket.fallbacks, fallbackKeyOf(key), clamped, maxFallbacks);
      }
    },

    purgeHost(hostID) {
      hosts.delete(hostID);
    },

    clear() {
      hosts.clear();
    },
  };
}
