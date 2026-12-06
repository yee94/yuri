import { Storage } from 'nsh';
import type { UsageAnalyticsResponse } from '../ui/src/types/usageAnalytics';
import type { ProviderResult } from '../ui/src/types/quota';
import type { UsageQuotaSnapshot } from './usage-insights-core';

/**
 * Device-local last-success snapshot for the Usage page, one record per Host identity.
 * It only seeds the first paint; the page still revalidates and replaces it with the Host's answer.
 */
interface UsageInsightsSnapshot {
  analytics: Array<[string, UsageAnalyticsResponse]>;
  quota: UsageQuotaSnapshot | null;
}

const STORAGE_PREFIX = 'yuri.mobile.usageInsights.v1.';
const MAX_ANALYTICS_ENTRIES = 6;
const WRITE_DELAY_MS = 800;

const snapshots = new Map<string, UsageInsightsSnapshot>();
const loads = new Map<string, Promise<UsageInsightsSnapshot>>();
const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** The identity carries Host URLs and authorization IDs, so only its hash names the record. */
function storageKey(identityKey: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < identityKey.length; index++) {
    hash ^= identityKey.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${STORAGE_PREFIX}${hash.toString(36)}`;
}

function snapshotFor(identityKey: string) {
  let snapshot = snapshots.get(identityKey);
  if (!snapshot) {
    snapshot = { analytics: [], quota: null };
    snapshots.set(identityKey, snapshot);
  }
  return snapshot;
}

function parse(raw: string | null): UsageInsightsSnapshot | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Omit<UsageInsightsSnapshot, 'quota'>> & { quota?: UsageQuotaSnapshot | ProviderResult[] | null };
    const analytics = Array.isArray(value.analytics)
      ? value.analytics.filter((entry): entry is [string, UsageAnalyticsResponse] =>
        Array.isArray(entry) && typeof entry[0] === 'string' && !!entry[1] && typeof entry[1] === 'object')
      : [];
    const quota = Array.isArray(value.quota)
      ? { results: value.quota, preferences: null }
      : Array.isArray(value.quota?.results) ? value.quota : null;
    return { analytics: analytics.slice(0, MAX_ANALYTICS_ENTRIES), quota };
  } catch {
    return null;
  }
}

function scheduleWrite(identityKey: string) {
  const pending = writeTimers.get(identityKey);
  if (pending !== undefined) clearTimeout(pending);
  writeTimers.set(identityKey, setTimeout(() => {
    writeTimers.delete(identityKey);
    const snapshot = snapshots.get(identityKey);
    if (snapshot) void Storage.setItem(storageKey(identityKey), JSON.stringify(snapshot)).catch(() => {});
  }, WRITE_DELAY_MS));
}

/** Reads the durable record once per identity; entries written in memory meanwhile stay newer. */
export function loadUsageInsightsCache(identityKey: string | null | undefined): Promise<void> {
  if (!identityKey) return Promise.resolve();
  let load = loads.get(identityKey);
  if (!load) {
    load = Storage.getItem(storageKey(identityKey)).then(parse, () => null).then((stored) => {
      const snapshot = snapshotFor(identityKey);
      if (stored) {
        const known = new Set(snapshot.analytics.map(([key]) => key));
        snapshot.analytics = [...snapshot.analytics, ...stored.analytics.filter(([key]) => !known.has(key))].slice(0, MAX_ANALYTICS_ENTRIES);
        snapshot.quota ??= stored.quota;
      }
      return snapshot;
    });
    loads.set(identityKey, load);
  }
  return load.then(() => {});
}

export function readCachedUsageAnalytics(identityKey: string | null | undefined, requestKey: string): UsageAnalyticsResponse | null {
  if (!identityKey) return null;
  return snapshots.get(identityKey)?.analytics.find(([key]) => key === requestKey)?.[1] ?? null;
}

export function writeCachedUsageAnalytics(identityKey: string | null | undefined, requestKey: string, analytics: UsageAnalyticsResponse) {
  if (!identityKey) return;
  const snapshot = snapshotFor(identityKey);
  snapshot.analytics = [[requestKey, analytics] as [string, UsageAnalyticsResponse], ...snapshot.analytics.filter(([key]) => key !== requestKey)].slice(0, MAX_ANALYTICS_ENTRIES);
  scheduleWrite(identityKey);
}

export function readCachedUsageQuota(identityKey: string | null | undefined): UsageQuotaSnapshot | null {
  if (!identityKey) return null;
  return snapshots.get(identityKey)?.quota ?? null;
}

export function writeCachedUsageQuota(identityKey: string | null | undefined, snapshot: UsageQuotaSnapshot) {
  if (!identityKey) return;
  snapshotFor(identityKey).quota = snapshot;
  scheduleWrite(identityKey);
}
