import { Storage } from 'nsh';
import type { UsageAnalyticsResponse } from '../ui/src/types/usageAnalytics';
import type { ProviderResult } from '../ui/src/types/quota';
import { createQueryClient } from './kit';
import type { UsageQuotaSnapshot } from './usage-insights-core';

/**
 * Device-local last-success snapshot for the Usage page, one record per Host identity.
 * It only seeds the first paint; the page still revalidates and replaces it with the Host's answer.
 */
type AnalyticsEntry = [string, UsageAnalyticsResponse];
interface UsageInsightsSnapshot { analytics: AnalyticsEntry[]; quota: UsageQuotaSnapshot | null }

const STORAGE_PREFIX = 'yuri.mobile.usageInsights.v1.';
const MAX_ANALYTICS_ENTRIES = 6;
const WRITE_DELAY_MS = 800;

const cacheClient = createQueryClient({ maxEntries: 16 });
const loads = new Map<string, Promise<UsageInsightsSnapshot>>();
const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** The identity carries Host URLs and authorization IDs, so only its hash names the record. */
function storageKey(identityKey: string) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < identityKey.length; i++) hash = Math.imul(hash ^ identityKey.charCodeAt(i), 0x01000193) >>> 0;
  return `${STORAGE_PREFIX}${hash.toString(36)}`;
}

const getSnapshot = (id: string) => cacheClient.getQueryData<UsageInsightsSnapshot>([id]);
const snapshotFor = (id: string) => getSnapshot(id) ?? cacheClient.setQueryData<UsageInsightsSnapshot>([id], { analytics: [], quota: null }, false);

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

export function writeCachedUsageQuota(id: string | null | undefined, snapshot: UsageQuotaSnapshot) {
  if (!id) return;
  snapshotFor(id).quota = snapshot;
  scheduleWrite(id);
}
