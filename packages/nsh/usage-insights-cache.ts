import { Storage } from 'nsh';
import type { UsageAnalyticsResponse } from '../ui/src/types/usageAnalytics';
import type { ProviderResult } from '../ui/src/types/quota';

/**
 * Device-local last-success snapshot and shared in-memory SWR store for Usage & Quota,
 * partitioned by Host identity (plus remote project target when viewing a remote session).
 * Durable snapshots only seed the first paint; only confirmed Host answers mark the cache fresh.
 */
export type UsageQuotaPreferences = {
  usageProviderOrder?: string[];
  usageDropdownProviders?: string[];
  magpieHiddenProviders?: string[];
  usageSelectedModels?: Record<string, string[]>;
  usageDisplayMode?: 'usage' | 'remaining';
  timeFormatPreference?: 'auto' | '12h' | '24h';
};
export type UsageQuotaSnapshot = { results: ProviderResult[]; preferences: UsageQuotaPreferences | null };
export type UsageQuotaWriteOptions = { confirmed?: boolean; now?: number };
export type UsageQuotaMergePatch = {
  builtins?: readonly ProviderResult[];
  removeBuiltinIds?: readonly string[];
  magpie?: {
    replaceAll?: boolean;
    replaceSourceIds?: readonly string[];
    results?: readonly ProviderResult[];
    removeProviderIds?: readonly string[];
  };
  preferences?: UsageQuotaPreferences | null;
};
export interface SharedQuotaCache {
  read(): UsageQuotaSnapshot | null;
  write(snapshot: UsageQuotaSnapshot, options?: UsageQuotaWriteOptions): void;
  merge(patch: UsageQuotaMergePatch, options?: UsageQuotaWriteOptions): void;
  isFresh(staleTime?: number, now?: number): boolean;
  subscribe(listener: (snapshot: UsageQuotaSnapshot) => void): () => void;
  load?: () => Promise<void>;
}

type AnalyticsEntry = [string, UsageAnalyticsResponse];
interface UsageInsightsSnapshot { analytics: AnalyticsEntry[]; quota: UsageQuotaSnapshot | null }
type QuotaListener = (snapshot: UsageQuotaSnapshot) => void;

const STORAGE_PREFIX = 'yuri.mobile.usageInsights.v1.';
const MAX_HOSTS = 16;
const MAX_ANALYTICS_ENTRIES = 6;
const WRITE_DELAY_MS = 800;
export const DEFAULT_QUOTA_STALE_MS = 10_000;

const snapshots = new Map<string, UsageInsightsSnapshot>();
const loads = new Map<string, Promise<UsageInsightsSnapshot>>();
const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const quotaFreshAt = new Map<string, number>();
const quotaListeners = new Map<string, Set<QuotaListener>>();
const knownIdentityKeys = new Set<string>();

/** Canonical Host/remote cache key shared by UsageDockBar, UsageInsights, SettingsUsage, and ChatSessionInfoSheet. */
export function usageHostCacheKey(
  connection: { id: string; url: string; authorizationID?: string | null } | null | undefined,
  remote?: { hubId: string; hostId: string; instanceId: string } | null,
): string | null {
  if (!connection) return null;
  return JSON.stringify(
    remote
      ? [connection.id, connection.url, connection.authorizationID ?? null, remote.hubId, remote.hostId, remote.instanceId]
      : [connection.id, connection.url, connection.authorizationID ?? null],
  );
}

/** Derives the canonical cache key from a ScopeLane identityKey. */
export function usageHostCacheKeyFromLane(laneIdentityKey: string | null | undefined): string | null {
  if (!laneIdentityKey) return null;
  try {
    const parsed = JSON.parse(laneIdentityKey) as [
      { id: string; url: string; authorizationID?: string | null } | null,
      { hubId: string; hostId: string; instanceId: string } | null | undefined,
    ];
    return Array.isArray(parsed) && parsed[0] ? usageHostCacheKey(parsed[0], parsed[1] ?? null) : null;
  } catch {
    return null;
  }
}

/** The identity carries Host URLs and authorization IDs, so only its hash names the record. */
function storageKey(identityKey: string) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < identityKey.length; i++) hash = Math.imul(hash ^ identityKey.charCodeAt(i), 0x01000193) >>> 0;
  return `${STORAGE_PREFIX}${hash.toString(36)}`;
}

const getSnapshot = (id: string) => {
  const existing = snapshots.get(id);
  if (existing) { snapshots.delete(id); snapshots.set(id, existing); }
  return existing;
};
const snapshotFor = (id: string) => {
  knownIdentityKeys.add(id);
  const existing = getSnapshot(id);
  if (existing) return existing;
  const created: UsageInsightsSnapshot = { analytics: [], quota: null };
  snapshots.set(id, created);
  while (snapshots.size > MAX_HOSTS) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
    quotaFreshAt.delete(oldest);
  }
  return created;
};

function notifyQuota(id: string, quota: UsageQuotaSnapshot) {
  const listeners = quotaListeners.get(id);
  if (!listeners?.size) return;
  for (const listener of [...listeners]) listener(quota);
}

function mergePreferences(prev: UsageQuotaPreferences | null, next: UsageQuotaPreferences | null | undefined): UsageQuotaPreferences | null {
  if (next === undefined) return prev;
  if (next === null) return prev;
  const merged: UsageQuotaPreferences = { ...(prev ?? {}) };
  if (next.usageProviderOrder !== undefined) merged.usageProviderOrder = next.usageProviderOrder;
  if (next.usageDropdownProviders !== undefined) merged.usageDropdownProviders = next.usageDropdownProviders;
  if (next.magpieHiddenProviders !== undefined) merged.magpieHiddenProviders = next.magpieHiddenProviders;
  if (next.usageSelectedModels !== undefined) merged.usageSelectedModels = next.usageSelectedModels;
  if (next.usageDisplayMode !== undefined) merged.usageDisplayMode = next.usageDisplayMode;
  if (next.timeFormatPreference !== undefined) merged.timeFormatPreference = next.timeFormatPreference;
  return merged;
}

function parse(raw: string | null): UsageInsightsSnapshot | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Omit<UsageInsightsSnapshot, 'quota'>> & { quota?: UsageQuotaSnapshot | ProviderResult[] | null };
    const analytics = Array.isArray(value.analytics)
      ? value.analytics.filter((e): e is AnalyticsEntry => Array.isArray(e) && typeof e[0] === 'string' && !!e[1] && typeof e[1] === 'object')
      : [];
    const quota = Array.isArray(value.quota) ? { results: value.quota, preferences: null } : Array.isArray(value.quota?.results) ? value.quota : null;
    return { analytics: analytics.slice(0, MAX_ANALYTICS_ENTRIES), quota };
  } catch { return null; }
}

function scheduleWrite(id: string) {
  clearTimeout(writeTimers.get(id));
  writeTimers.set(id, setTimeout(() => {
    writeTimers.delete(id);
    const snapshot = getSnapshot(id);
    if (snapshot) void Storage.setItem(storageKey(id), JSON.stringify(snapshot)).catch(() => {});
  }, WRITE_DELAY_MS));
}

/** Reads the durable record once per identity; entries written in memory meanwhile stay newer. */
export function loadUsageInsightsCache(identityKey: string | null | undefined): Promise<void> {
  if (!identityKey) return Promise.resolve();
  knownIdentityKeys.add(identityKey);
  let load = loads.get(identityKey);
  if (!load) {
    load = Storage.getItem(storageKey(identityKey)).then(parse, () => null).then((stored) => {
      const snapshot = snapshotFor(identityKey);
      if (stored) {
        const known = new Set(snapshot.analytics.map(([key]) => key));
        snapshot.analytics = [...snapshot.analytics, ...stored.analytics.filter(([key]) => !known.has(key))].slice(0, MAX_ANALYTICS_ENTRIES);
        if (!snapshot.quota && stored.quota) {
          snapshot.quota = stored.quota;
          notifyQuota(identityKey, stored.quota);
        }
      }
      return snapshot;
    });
    loads.set(identityKey, load);
  }
  return load.then(() => {});
}

export const readCachedUsageAnalytics = (id: string | null | undefined, requestKey: string): UsageAnalyticsResponse | null =>
  (id ? getSnapshot(id)?.analytics.find(([key]) => key === requestKey)?.[1] ?? null : null);

export function writeCachedUsageAnalytics(id: string | null | undefined, requestKey: string, analytics: UsageAnalyticsResponse) {
  if (!id) return;
  const snapshot = snapshotFor(id);
  snapshot.analytics = [[requestKey, analytics] as AnalyticsEntry, ...snapshot.analytics.filter(([key]) => key !== requestKey)].slice(0, MAX_ANALYTICS_ENTRIES);
  scheduleWrite(id);
}

export const readCachedUsageQuota = (id: string | null | undefined): UsageQuotaSnapshot | null =>
  (id ? getSnapshot(id)?.quota ?? null : null);

export function writeCachedUsageQuota(id: string | null | undefined, snapshot: UsageQuotaSnapshot, options?: UsageQuotaWriteOptions) {
  if (!id) return;
  const entry = snapshotFor(id);
  const next: UsageQuotaSnapshot = {
    results: snapshot.results,
    preferences: mergePreferences(entry.quota?.preferences ?? null, snapshot.preferences),
  };
  entry.quota = next;
  if (options?.confirmed) quotaFreshAt.set(id, options.now ?? Date.now());
  scheduleWrite(id);
  notifyQuota(id, next);
}

export function mergeCachedUsageQuota(id: string | null | undefined, patch: UsageQuotaMergePatch, options?: UsageQuotaWriteOptions) {
  if (!id) return;
  const entry = snapshotFor(id);
  const prev = entry.quota ?? { results: [], preferences: null };
  let builtins = prev.results.filter((r) => r.source !== 'magpie');
  let magpie = prev.results.filter((r) => r.source === 'magpie');

  if (patch.removeBuiltinIds?.length) {
    const removed = new Set(patch.removeBuiltinIds);
    builtins = builtins.filter((r) => !removed.has(r.providerId));
  }
  if (patch.builtins?.length) {
    const nextBuiltins = [...builtins];
    for (const item of patch.builtins) {
      const idx = nextBuiltins.findIndex((r) => r.providerId === item.providerId);
      if (idx >= 0) nextBuiltins[idx] = item;
      else nextBuiltins.push(item);
    }
    builtins = nextBuiltins;
  }

  if (patch.magpie) {
    const { replaceAll, replaceSourceIds, results, removeProviderIds } = patch.magpie;
    let nextMagpie = replaceAll ? [] : [...magpie];
    if (!replaceAll && replaceSourceIds?.length) {
      const replaced = new Set(replaceSourceIds);
      nextMagpie = nextMagpie.filter((r) => !r.sourceId || !replaced.has(r.sourceId));
    }
    if (removeProviderIds?.length) {
      const removed = new Set(removeProviderIds);
      nextMagpie = nextMagpie.filter((r) => !removed.has(r.providerId));
    }
    if (results?.length) {
      for (const item of results) {
        const idx = nextMagpie.findIndex((r) => r.providerId === item.providerId);
        if (idx >= 0) nextMagpie[idx] = item;
        else nextMagpie.push(item);
      }
    }
    magpie = nextMagpie;
  }

  const next: UsageQuotaSnapshot = {
    results: [...builtins, ...magpie],
    preferences: mergePreferences(prev.preferences, patch.preferences),
  };
  entry.quota = next;
  if (options?.confirmed) quotaFreshAt.set(id, options.now ?? Date.now());
  scheduleWrite(id);
  notifyQuota(id, next);
}

export function isCachedUsageQuotaFresh(
  id: string | null | undefined,
  staleTime = DEFAULT_QUOTA_STALE_MS,
  now = Date.now(),
): boolean {
  if (!id || !getSnapshot(id)?.quota) return false;
  const at = quotaFreshAt.get(id);
  if (at === undefined) return false;
  const age = now - at;
  return age >= 0 && age < staleTime;
}

export function subscribeCachedUsageQuota(id: string | null | undefined, listener: QuotaListener): () => void {
  if (!id) return () => {};
  let set = quotaListeners.get(id);
  if (!set) {
    set = new Set();
    quotaListeners.set(id, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) quotaListeners.delete(id);
  };
}

/** Binds one Host/remote identity to the shared quota cache and SWR bus. */
export function createHostUsageQuotaCache(id: string | null | undefined): SharedQuotaCache | undefined {
  if (!id) return undefined;
  return {
    read: () => readCachedUsageQuota(id),
    write: (snapshot, options) => writeCachedUsageQuota(id, snapshot, options),
    merge: (patch, options) => mergeCachedUsageQuota(id, patch, options),
    isFresh: (staleTime = DEFAULT_QUOTA_STALE_MS, now = Date.now()) => isCachedUsageQuotaFresh(id, staleTime, now),
    subscribe: (listener) => subscribeCachedUsageQuota(id, listener),
    load: () => loadUsageInsightsCache(id),
  };
}

/** Retires memory and durable Usage/Quota records associated with a revoked Host authorization. */
export async function retireUsageInsightsAuthorization(connectionID: string, authorizationID: string): Promise<void> {
  const removals: Promise<unknown>[] = [];
  for (const id of [...knownIdentityKeys]) {
    let matches = false;
    try {
      const parsed: unknown = JSON.parse(id);
      matches = Array.isArray(parsed) && parsed[0] === connectionID && (parsed[2] ?? null) === authorizationID;
    } catch { matches = false; }
    if (!matches) continue;
    knownIdentityKeys.delete(id);
    clearTimeout(writeTimers.get(id));
    writeTimers.delete(id);
    loads.delete(id);
    quotaFreshAt.delete(id);
    snapshots.delete(id);
    removals.push(Storage.removeItem(storageKey(id)).catch(() => {}));
  }
  await Promise.all(removals);
}
