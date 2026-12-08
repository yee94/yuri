import { Storage } from 'nsh';
import type { UsageAnalyticsResponse } from '../ui/src/types/usageAnalytics';
import type { ProviderResult } from '../ui/src/types/quota';
import type { UsageQuotaPreferences, UsageQuotaSnapshot } from './usage-insights-core';

/**
 * Device-local last-success snapshot and live shared SWR quota bus, one record per Host identity.
 * Disk hydration only seeds the first paint (never marks fresh); live Host responses refresh memory SWR
 * and broadcast updates across Desktop Services popover, Usage panel, Chat info sheet, and Settings.
 */
type AnalyticsEntry = [string, UsageAnalyticsResponse];
interface UsageInsightsSnapshot { analytics: AnalyticsEntry[]; quota: UsageQuotaSnapshot | null }

export type UsageQuotaFreshScope = 'header' | 'all';
export type UsageQuotaCacheListener = (snapshot: UsageQuotaSnapshot, meta: { origin?: object; fresh: boolean; source: 'disk' | 'live' }) => void;
export interface UsageQuotaMergePatch {
  results?: readonly ProviderResult[];
  upsertResults?: readonly ProviderResult[];
  removeProviderIds?: readonly string[];
  replaceMagpieSourceIds?: readonly string[];
  replaceAllMagpie?: boolean;
  preferences?: UsageQuotaPreferences | null;
  fresh?: boolean;
  freshScope?: UsageQuotaFreshScope;
  now?: number;
  origin?: object;
}
export interface HostUsageQuotaCache {
  readonly key: string;
  load(): Promise<void>;
  read(): UsageQuotaSnapshot | null;
  isFresh(scope?: UsageQuotaFreshScope, staleMs?: number, now?: number): boolean;
  write(snapshot: UsageQuotaSnapshot, options?: { fresh?: boolean; freshScope?: UsageQuotaFreshScope; now?: number; origin?: object }): UsageQuotaSnapshot;
  merge(patch: UsageQuotaMergePatch): UsageQuotaSnapshot;
  subscribe(listener: UsageQuotaCacheListener): () => void;
}

export const QUOTA_SWR_STALE_MS = 10_000;

const STORAGE_PREFIX = 'yuri.mobile.usageInsights.v1.';
const AUTH_INDEX_PREFIX = `${STORAGE_PREFIX}auth.`;
const MAX_SNAPSHOTS = 16;
const MAX_ANALYTICS_ENTRIES = 6;
const WRITE_DELAY_MS = 800;

const snapshots = new Map<string, UsageInsightsSnapshot>();
const loads = new Map<string, Promise<UsageInsightsSnapshot>>();
const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const freshRecords = new Map<string, { at: number; scope: UsageQuotaFreshScope }>();
const quotaListeners = new Map<string, Set<UsageQuotaCacheListener>>();
const trackedIdentityKeys = new Set<string>();

type HostIdentityLike = { id: string; url: string; authorizationID?: string | null };
type RemoteIdentityLike = { hubId?: string | null; hostId?: string | null; instanceId?: string | null; scopeGeneration?: number | string | null };

/** Canonical Host cache key shared by Desktop Services popover, Usage panels, Settings, and UsageDockBar. */
export function usageHostCacheKey(identity: HostIdentityLike | null | undefined): string | null {
  return identity?.id ? JSON.stringify([identity.id, identity.url, identity.authorizationID ?? null]) : null;
}

/** Canonical Host cache key for remote project sessions so remote quotas stay isolated from the primary Host. */
export function usageRemoteHostCacheKey(
  identity: HostIdentityLike | null | undefined,
  remote: RemoteIdentityLike | null | undefined,
): string | null {
  if (!identity?.id) return null;
  if (!remote) return usageHostCacheKey(identity);
  return JSON.stringify([
    'remote',
    identity.id,
    identity.url,
    identity.authorizationID ?? null,
    remote.hubId ?? null,
    remote.hostId ?? null,
    remote.instanceId ?? null,
    remote.scopeGeneration ?? null,
  ]);
}

/** Normalizes a `ScopeLane.identityKey` (`[identity, remote]`) into the canonical shared usage cache key. */
export function usageHostCacheKeyFromLane(laneIdentityKey: string | null | undefined): string | null {
  if (!laneIdentityKey) return null;
  try {
    const parsed = JSON.parse(laneIdentityKey) as unknown;
    if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === 'object') {
      const id = parsed[0] as HostIdentityLike;
      const remote = parsed[1] && typeof parsed[1] === 'object' ? (parsed[1] as RemoteIdentityLike) : null;
      return usageRemoteHostCacheKey(id, remote);
    }
  } catch {
    // Non-JSON synthetic test keys fall through verbatim.
  }
  return laneIdentityKey;
}

function hashKey(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(36);
}

/** The identity carries Host URLs and authorization IDs, so only its hash names the record. */
function storageKey(identityKey: string) {
  return `${STORAGE_PREFIX}${hashKey(identityKey)}`;
}

function authIndexKey(connectionID: string, authorizationID: string) {
  return `${AUTH_INDEX_PREFIX}${hashKey(JSON.stringify([connectionID, authorizationID]))}`;
}

function authTupleFromIdentity(identityKey: string): [string, string] | null {
  try {
    const parsed = JSON.parse(identityKey) as unknown;
    if (!Array.isArray(parsed)) return null;
    if (parsed[0] === 'remote') {
      return typeof parsed[1] === 'string' && typeof parsed[3] === 'string' && parsed[3]
        ? [parsed[1], parsed[3]]
        : null;
    }
    return typeof parsed[0] === 'string' && typeof parsed[2] === 'string' && parsed[2]
      ? [parsed[0], parsed[2]]
      : null;
  } catch {
    return null;
  }
}

const getSnapshot = (id: string) => snapshots.get(id);
const snapshotFor = (id: string) => {
  trackedIdentityKeys.add(id);
  const existing = snapshots.get(id);
  if (existing) {
    snapshots.delete(id);
    snapshots.set(id, existing);
    return existing;
  }
  const created: UsageInsightsSnapshot = { analytics: [], quota: null };
  snapshots.set(id, created);
  while (snapshots.size > MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
  }
  return created;
};

function parse(raw: string | null): UsageInsightsSnapshot | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Omit<UsageInsightsSnapshot, 'quota'>> & { quota?: UsageQuotaSnapshot | ProviderResult[] | null };
    const analytics = Array.isArray(value.analytics)
      ? value.analytics.filter((e): e is AnalyticsEntry => Array.isArray(e) && typeof e[0] === 'string' && !!e[1] && typeof e[1] === 'object')
      : [];
    const quota: UsageQuotaSnapshot | null = Array.isArray(value.quota)
      ? { results: value.quota, preferences: null }
      : Array.isArray(value.quota?.results)
        ? {
            results: value.quota.results,
            preferences: value.quota.preferences ?? null,
            ...(typeof value.quota.updatedAt === 'number' && Number.isFinite(value.quota.updatedAt) ? { updatedAt: value.quota.updatedAt } : {}),
          }
        : null;
    return { analytics: analytics.slice(0, MAX_ANALYTICS_ENTRIES), quota };
  } catch { return null; }
}

async function recordAuthStorageKey(identityKey: string, key: string): Promise<void> {
  const tuple = authTupleFromIdentity(identityKey);
  if (!tuple || typeof Storage?.getItem !== 'function' || typeof Storage?.setItem !== 'function') return;
  const idxKey = authIndexKey(tuple[0], tuple[1]);
  try {
    const raw = await Storage.getItem(idxKey);
    const list = raw ? JSON.parse(raw) : [];
    const keys = Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
    if (!keys.includes(key)) {
      keys.push(key);
      await Storage.setItem(idxKey, JSON.stringify(keys));
    }
  } catch {
    // Best-effort durable key tracking; in-memory keys are still cleared on retirement.
  }
}

function scheduleWrite(id: string) {
  clearTimeout(writeTimers.get(id));
  writeTimers.set(id, setTimeout(() => {
    writeTimers.delete(id);
    const snapshot = getSnapshot(id);
    if (!snapshot || typeof Storage?.setItem !== 'function') return;
    const key = storageKey(id);
    void Storage.setItem(key, JSON.stringify(snapshot))
      .then(() => recordAuthStorageKey(id, key))
      .catch(() => {});
  }, WRITE_DELAY_MS));
}

function notifyQuotaListeners(id: string, snapshot: UsageQuotaSnapshot, meta: { origin?: object; fresh: boolean; source: 'disk' | 'live' }) {
  const listeners = quotaListeners.get(id);
  if (!listeners?.size) return;
  for (const listener of [...listeners]) listener(snapshot, meta);
}

function mergePreferences(
  prev: UsageQuotaPreferences | null | undefined,
  next: UsageQuotaPreferences | null | undefined,
): UsageQuotaPreferences | null {
  if (!next) return prev ?? null;
  const definedEntries = Object.entries(next).filter(([, v]) => v !== undefined);
  if (definedEntries.length === 0) return prev ?? null;
  return { ...(prev ?? {}), ...Object.fromEntries(definedEntries) } as UsageQuotaPreferences;
}

function recordFreshness(id: string, scope: UsageQuotaFreshScope, at: number) {
  const prev = freshRecords.get(id);
  if (scope === 'all' || !prev) {
    freshRecords.set(id, { at, scope });
    return;
  }
  // Never downgrade an already-fresh 'all' scope to 'header' within the same fresh window.
  const keepAll = prev.scope === 'all' && at - prev.at >= 0 && at - prev.at < QUOTA_SWR_STALE_MS;
  freshRecords.set(id, { at, scope: keepAll ? 'all' : scope });
}

/** Reads the durable record once per identity; entries written in memory meanwhile stay newer. */
export function loadUsageInsightsCache(identityKey: string | null | undefined): Promise<void> {
  if (!identityKey) return Promise.resolve();
  trackedIdentityKeys.add(identityKey);
  let load = loads.get(identityKey);
  if (!load) {
    load = (typeof Storage?.getItem === 'function' ? Storage.getItem(storageKey(identityKey)) : Promise.resolve(null))
      .then(parse, () => null)
      .then((stored) => {
        const snapshot = snapshotFor(identityKey);
        if (stored) {
          const known = new Set(snapshot.analytics.map(([key]) => key));
          snapshot.analytics = [...snapshot.analytics, ...stored.analytics.filter(([key]) => !known.has(key))].slice(0, MAX_ANALYTICS_ENTRIES);
          if (!snapshot.quota && stored.quota) {
            // Disk hydration only seeds the initial paint; it intentionally never marks memory SWR fresh.
            snapshot.quota = stored.quota;
            notifyQuotaListeners(identityKey, stored.quota, { fresh: false, source: 'disk' });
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

export function isCachedUsageQuotaFresh(
  id: string | null | undefined,
  scope: UsageQuotaFreshScope = 'header',
  staleMs = QUOTA_SWR_STALE_MS,
  now = Date.now(),
): boolean {
  if (!id) return false;
  const rec = freshRecords.get(id);
  if (!rec) return false;
  if (scope === 'all' && rec.scope !== 'all') return false;
  const age = now - rec.at;
  return age >= 0 && age < staleMs;
}

export function writeCachedUsageQuota(
  id: string | null | undefined,
  snapshot: UsageQuotaSnapshot,
  options?: { fresh?: boolean; freshScope?: UsageQuotaFreshScope; now?: number; origin?: object },
): UsageQuotaSnapshot {
  const now = options?.now ?? Date.now();
  const normalized: UsageQuotaSnapshot = {
    results: [...snapshot.results],
    preferences: snapshot.preferences ? { ...snapshot.preferences } : null,
    updatedAt: typeof snapshot.updatedAt === 'number' && Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : now,
  };
  if (!id) return normalized;
  snapshotFor(id).quota = normalized;
  const fresh = options?.fresh ?? true;
  if (fresh) recordFreshness(id, options?.freshScope ?? 'all', now);
  scheduleWrite(id);
  notifyQuotaListeners(id, normalized, { origin: options?.origin, fresh, source: 'live' });
  return normalized;
}

export function mergeCachedUsageQuota(id: string | null | undefined, patch: UsageQuotaMergePatch): UsageQuotaSnapshot {
  const prev = id ? getSnapshot(id)?.quota ?? null : null;
  const now = patch.now ?? Date.now();
  let nextResults: ProviderResult[] = patch.results ? [...patch.results] : [...(prev?.results ?? [])];

  if (patch.replaceAllMagpie) {
    nextResults = nextResults.filter((item) => item.source !== 'magpie');
  } else if (patch.replaceMagpieSourceIds?.length) {
    const replaced = new Set(patch.replaceMagpieSourceIds);
    nextResults = nextResults.filter((item) => !(item.source === 'magpie' && item.sourceId && replaced.has(item.sourceId)));
  }

  if (patch.removeProviderIds?.length) {
    const removed = new Set(patch.removeProviderIds);
    nextResults = nextResults.filter((item) => !removed.has(item.providerId));
  }

  if (patch.upsertResults?.length) {
    for (const item of patch.upsertResults) {
      const idx = nextResults.findIndex((existing) => existing.providerId === item.providerId);
      if (idx >= 0) nextResults[idx] = item;
      else nextResults.push(item);
    }
  }

  const nextPreferences = mergePreferences(prev?.preferences, patch.preferences);
  const touchedResults = Boolean(
    patch.results || patch.upsertResults?.length || patch.removeProviderIds?.length || patch.replaceAllMagpie || patch.replaceMagpieSourceIds?.length,
  );
  const updatedAt = patch.fresh === true || touchedResults ? now : prev?.updatedAt;
  const nextSnapshot: UsageQuotaSnapshot = {
    results: nextResults,
    preferences: nextPreferences,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };

  if (!id) return nextSnapshot;
  snapshotFor(id).quota = nextSnapshot;
  const fresh = patch.fresh === true;
  if (fresh) recordFreshness(id, patch.freshScope ?? 'all', now);
  scheduleWrite(id);
  notifyQuotaListeners(id, nextSnapshot, { origin: patch.origin, fresh, source: 'live' });
  return nextSnapshot;
}

export function subscribeCachedUsageQuota(id: string | null | undefined, listener: UsageQuotaCacheListener): () => void {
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

/** Creates a Host-scoped handle onto the single shared quota SWR store. */
export function createHostUsageQuotaCache(identityKey: string | null | undefined): HostUsageQuotaCache | null {
  if (!identityKey) return null;
  return {
    key: identityKey,
    load: () => loadUsageInsightsCache(identityKey),
    read: () => readCachedUsageQuota(identityKey),
    isFresh: (scope = 'header', staleMs = QUOTA_SWR_STALE_MS, now = Date.now()) =>
      isCachedUsageQuotaFresh(identityKey, scope, staleMs, now),
    write: (snapshot, options) => writeCachedUsageQuota(identityKey, snapshot, options),
    merge: (patch) => mergeCachedUsageQuota(identityKey, patch),
    subscribe: (listener) => subscribeCachedUsageQuota(identityKey, listener),
  };
}

/** Purges in-memory and durable usage/quota records belonging to a retired Host authorization. */
export async function retireUsageInsightsAuthorization(connectionID: string, authorizationID: string): Promise<void> {
  const keysToRemove = new Set<string>();
  for (const id of [...trackedIdentityKeys]) {
    const tuple = authTupleFromIdentity(id);
    if (!tuple || tuple[0] !== connectionID || tuple[1] !== authorizationID) continue;
    clearTimeout(writeTimers.get(id));
    writeTimers.delete(id);
    loads.delete(id);
    freshRecords.delete(id);
    quotaListeners.delete(id);
    snapshots.delete(id);
    trackedIdentityKeys.delete(id);
    keysToRemove.add(storageKey(id));
  }

  const idxKey = authIndexKey(connectionID, authorizationID);
  if (typeof Storage?.getItem === 'function') {
    const raw = await Storage.getItem(idxKey).catch(() => null);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const key of parsed) if (typeof key === 'string' && key) keysToRemove.add(key);
        }
      } catch {
        // Malformed index is removed below.
      }
    }
  }

  if (typeof Storage?.removeItem === 'function') {
    await Promise.all([...keysToRemove].map((key) => Storage.removeItem(key)));
    await Storage.removeItem(idxKey);
  }
}
