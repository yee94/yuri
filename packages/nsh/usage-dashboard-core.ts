import type { UsageAnalyticsBucket, UsageAnalyticsResponse } from '../ui/src/types/usageAnalytics';
import type { ProviderResult, UsageWindow } from '../ui/src/types/quota';

export function compactQuotaTitle(result: ProviderResult) {
  if (result.source !== 'magpie') return result.providerName;
  return result.providerName.replace(/(?:\s*·\s*Remote Magpie)?\s*·\s*Magpie$/i, '').trim() || result.providerName;
}

export function quotaAccountSubtitle(result: ProviderResult, index: number, compact = false) {
  const usage = result.usage;
  const account = usage?.accounts?.[index];
  if (!account) return { identity: usage?.accounts?.length ? '' : usage?.accountLabel?.trim() ?? '', extra: '' };
  const user = account.user?.trim();
  const name = account.name?.trim();
  const plan = account.plan?.trim();
  if (compact && user && name && name !== user && name !== plan && name !== compactQuotaTitle(result) &&
      /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(user)) {
    return { identity: name, extra: plan ?? '' };
  }
  const labels = [user, name, plan].filter((label): label is string => !!label && label !== result.providerName);
  const [identity = '', ...extra] = [...new Set(labels)];
  return { identity, extra: extra.join(' · ') };
}

export const mobileMetrics = ['costUsd', 'totalTokens'] as const;
export const metrics = [...mobileMetrics, 'sessions', 'turns'] as const;
export type UsageMetric = (typeof metrics)[number];

export function defaultUsageMetric(summary: Pick<UsageAnalyticsResponse['summary'], 'costUsd' | 'totalTokens'>): UsageMetric {
  return summary.costUsd === 0 && summary.totalTokens > 0 ? 'totalTokens' : 'costUsd';
}
export const bucketValue = (bucket: UsageAnalyticsBucket, metric: UsageMetric) =>
  bucket[metric === 'costUsd' ? 'totalCostUsd' : metric];

/** Daily cells use the same time zone and filters as the current series. */
export function previousValues(data: UsageAnalyticsResponse, metric: UsageMetric): number[] {
  if (!data.previousPeriod || !data.buckets.length) return [];
  if (data.meta.bucketGranularity === 'hour')
    return data.previousPeriod.hourly?.slice(0, data.buckets.length).map((row) => row[metric]) ?? [];
  if (data.meta.bucketGranularity !== 'day') return [];
  const first = data.heatmap.findIndex((cell) => cell.ts === data.buckets[0]!.ts);
  return first < data.buckets.length ? [] : data.heatmap.slice(first - data.buckets.length, first).map((cell) => cell[metric]);
}

export function sortedUsage<T extends Record<UsageMetric, number>>(rows: readonly T[], metric: UsageMetric) {
  return [...rows].sort((a, b) => b[metric] - a[metric] || b.totalTokens - a.totalTokens);
}

type Entry = [string, UsageWindow];
export function quotaCardWidth(width: number) {
  return width >= 1060 ? '32.5%' : width >= 704 ? '49%' : '100%';
}

// Assign in saved order. Reading card tops from top to bottom, then left to right, recovers that order.
export function quotaLayout(ids: readonly string[], heights: ReadonlyMap<string, number>, width: number) {
  const cardWidth = quotaCardWidth(width);
  if (cardWidth === '100%') return null;
  const columns = cardWidth === '49%' ? 2 : 3;
  const stride = (100 - parseFloat(cardWidth)) / (columns - 1);
  const bottoms = Array<number>(columns).fill(0);
  const positions = new Map<string, { top: number; left: `${number}%` }>();
  for (const id of ids) {
    const height = heights.get(id);
    if (!height) return null;
    const top = Math.min(...bottoms);
    const column = bottoms.indexOf(top);
    positions.set(id, { top, left: `${column * stride}%` });
    bottoms[column] = top + height + 12;
  }
  return { positions, height: Math.max(0, ...bottoms) - (ids.length ? 12 : 0) };
}

export function quotaRemaining(w: UsageWindow) {
  const remaining = w.remainingPercent ?? (w.usedPercent == null ? null : 100 - w.usedPercent);
  return remaining == null || !Number.isFinite(remaining) ? null : Math.min(100, Math.max(0, remaining));
}

export function quotaTone(remaining: number) {
  return remaining <= 20 ? 'critical' : remaining <= 50 ? 'warning' : 'safe';
}

const label = (entry: Entry) => entry[1].label || entry[0];
const duration = (entry: Entry) => {
  const name = label(entry).split('·').pop()!.trim();
  if (/^(7\s*(d|days?|天)|weekly)$/i.test(name)) return 604800;
  if (/^5\s*(h|hours?|小时)$/i.test(name)) return 18000;
  return entry[1].windowSeconds;
};

/** Never combine accounts, infer a shared pool from equal readings, or add different units. */
export function quotaSummaries(entries: Entry[]) {
  const pools = new Map<string, Entry[]>();
  for (const entry of entries) {
    const family = entry[1].pool?.trim() || /^(Gemini|Claude & GPT)\s*·/i.exec(label(entry))?.[1] || '';
    const group = pools.get(family) ?? [];
    group.push(entry);
    pools.set(family, group);
  }
  return [...pools].map(([pool, group]) => {
    const meters = group.filter((e) => quotaRemaining(e[1]) !== null);
    const lowest = meters.reduce<Entry | undefined>(
      (a, b) => (!a || quotaRemaining(b[1])! < quotaRemaining(a[1])! ? b : a),
      undefined
    );
    const weekly = meters.find((e) => duration(e) === 604800);
    const main = meters.find((e) => /^total$/i.test(label(e))) ?? weekly ?? lowest ?? group[0]!;
    const other = meters.filter((e) => e !== main);
    const secondary =
      lowest && quotaRemaining(lowest[1])! < quotaRemaining(main[1])!
        ? lowest
        : other.find((e) => duration(e) === 18000) ??
          group.find((e) => e !== main && label(e) === 'credits_balance') ??
          other.find((e) => quotaRemaining(e[1]) !== quotaRemaining(main[1]));
    return { pool, main, secondary, weekly: main === weekly };
  });
}
