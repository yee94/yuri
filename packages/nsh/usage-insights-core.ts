import type { ProviderResult, QuotaProviderId, UsageWindow, UsageWindows } from '../ui/src/types/quota';
import { orderQuotaProviders, QUOTA_PROVIDERS } from '../ui/src/lib/quota/providers';
import type { UsageAnalyticsBucket, UsageAnalyticsCurrency, UsageAnalyticsGroupBy, UsageAnalyticsRange, UsageAnalyticsResponse, UsageAnalyticsSeriesItem } from '../ui/src/types/usageAnalytics';
import { createLaneOwner, createQueryClient, createStore, createTimeout } from './kit';
import type { SettingsRequest, SettingsRequestLane } from './settings-protocol';
import { createSettingsUsage, magpieRefreshKey, resolveMagpieRefreshTarget, usageAccountRows, usageHeaderProviders, usageModelSelection, type MagpieRefreshTarget, type UsageState } from './settings-usage-core';
import type { HostUsageQuotaCache } from './usage-insights-cache';

const USD_TO_CNY_RATE = 7.25, ANALYTICS_STALE_MS = 60_000;
export const USAGE_HERO_CACHE_TTL_MS = 60_000;
const clampNum = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const stringIds = (v: unknown) => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : undefined);
const currencyScale = (usd: number, currency: UsageAnalyticsCurrency, nonNeg = false) => ({ amount: (fin(usd) ? (nonNeg ? Math.max(0, usd) : usd) : 0) * (currency === 'CNY' ? USD_TO_CNY_RATE : 1), sym: currency === 'CNY' ? '¥' : '$' });

export type UsageInsightsSegment = 'overview' | 'limits';
export type UsageLimitsFilter = 'all' | 'low' | 'magpie';
export type UsageOrbTone = 'idle' | 'calm' | 'active' | 'warm' | 'peak';
export type QuotaCard = { id: QuotaProviderId; result: ProviderResult; rows: ReturnType<typeof usageAccountRows>; models: Array<[string, UsageWindows]>; hasLowQuota: boolean; isMagpie: boolean };
export type UsageInsightsState = {
  segment: UsageInsightsSegment; range: UsageAnalyticsRange; groupBy: UsageAnalyticsGroupBy;
  provider: string | null; model: string | null; project: string | null;
  currency: UsageAnalyticsCurrency; limitsFilter: UsageLimitsFilter; limitsDisplayMode: 'remaining' | 'usage';
  analytics: UsageAnalyticsResponse | null; analyticsLoading: boolean; analyticsRefreshing: boolean;
  analyticsError: boolean; usage: UsageState; quotaCards: QuotaCard[]; hasUnreadLowQuota: boolean;
};
export type UsageSeriesShare = { key: string; label: string; costUsd: number; share: number };
export type UsageQuotaPreferences = Partial<Pick<NonNullable<UsageState['settings']>, 'usageProviderOrder' | 'usageDropdownProviders' | 'magpieHiddenProviders' | 'usageSelectedModels'>> & {
  usageDisplayMode?: 'usage' | 'remaining';
  timeFormatPreference?: 'auto' | '12h' | '24h';
  usageAutoRefresh?: boolean;
  usageRefreshIntervalMs?: number;
  usageShowPredValues?: boolean;
  magpieUsageUrl?: string;
};
export type UsageQuotaSnapshot = { results: ProviderResult[]; preferences: UsageQuotaPreferences | null; updatedAt?: number };
export type UsageHeroSummary = { identityKey: string; startTs: number; generatedAt: number; fetchedAt: number; hasAnalytics: boolean; costUsd: number; totalTokens: number };
export interface UsageInsightsCache {
  readAnalytics(requestKey: string): UsageAnalyticsResponse | null; writeAnalytics(requestKey: string, analytics: UsageAnalyticsResponse): void;
  readQuota(): UsageQuotaSnapshot | null; writeQuota(snapshot: UsageQuotaSnapshot): void;
  /** Optional shared Host quota SWR bus; when provided, coordinates freshness and cross-surface updates. */
  quota?: HostUsageQuotaCache | null;
}
export interface UsageInsightsDependencies {
  initialRange?: 'today' | '7d';
  send: SettingsRequest; current: () => boolean; directory?: string; changed?: (next: UsageInsightsState) => void;
  tzOffsetMinutes?: number; identityKey?: string; defaultCurrency?: UsageAnalyticsCurrency; now?: () => number;
  /** Last successful answers for this Host, painted first and then revalidated. */
  cache?: UsageInsightsCache;
}
export { magpieRefreshKey, resolveMagpieRefreshTarget, type MagpieRefreshTarget };

export const clampUsagePercent = (v: number | null | undefined): number | null => (fin(v) ? clampNum(Math.round(v), 0, 100) : null);
export const localeDefaultUsageCurrency = (activeLocale: string): UsageAnalyticsCurrency => (/^zh\b/i.test(activeLocale) ? 'CNY' : 'USD');
/** An explicit in-page currency choice wins over the language default everywhere usage spend is shown. */
export const resolveUsageDisplayCurrency = (activeLocale: string, pref: UsageAnalyticsCurrency | null | undefined): UsageAnalyticsCurrency =>
  (pref === 'USD' || pref === 'CNY' ? pref : localeDefaultUsageCurrency(activeLocale));

export function formatInsightsCurrency(usd: number, currency: UsageAnalyticsCurrency): string {
  const { amount, sym } = currencyScale(usd, currency);
  return amount === 0 ? `${sym}0.00` : amount >= 1000 ? `${sym}${Math.round(amount).toLocaleString()}` : `${sym}${amount.toFixed(amount >= 100 ? 1 : amount >= 0.01 ? 2 : 4)}`;
}

/** Ultra-compact spend label (<=5 chars) sized cleanly for the 62pt circular Usage Tab orb. */
export function formatInsightsCompactOrbCurrency(usd: number, currency: UsageAnalyticsCurrency): string {
  const { amount, sym } = currencyScale(usd, currency, true), trim = (v: number) => v.toFixed(1).replace(/\.0$/, '');
  return amount >= 1e6 ? `${sym}${trim(amount / 1e6)}M` : amount >= 9_950 ? `${sym}${Math.round(amount / 1000)}K`
    : amount >= 999.5 ? `${sym}${trim(amount / 1000)}K` : amount >= 9.95 ? `${sym}${Math.round(amount)}` : amount >= 0.05 ? `${sym}${trim(amount)}` : `${sym}0`;
}

/** Maps today's USD spend to a semantic chromatic glass temperature tier for the circular Usage Tab orb. */
export const resolveUsageOrbTone = (costUsd: number | null | undefined, hasAnalytics: boolean): UsageOrbTone =>
  (!hasAnalytics || !fin(costUsd) ? 'idle' : costUsd >= 650 ? 'peak' : costUsd >= 250 ? 'warm' : costUsd >= 50 ? 'active' : 'calm');

export function formatInsightsCompact(value: number): string {
  const n = fin(value) ? value : 0;
  return n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}K` : Math.round(n).toLocaleString();
}

export function formatInsightsDelta(delta: number | null | undefined): string | null {
  if (!fin(delta)) return null;
  if (delta === 0) return '0%';
  const r = Math.abs(delta) >= 100 ? Math.round(delta) : Number(delta.toFixed(1));
  return `${r > 0 ? '+' : ''}${r}%`;
}

export function formatInsightsShare(share: number): string {
  const pct = clampNum((fin(share) ? share : 0) * 100, 0, 100);
  return pct === 0 ? '0%' : pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}

/** Maps a horizontal pager scroll offset to the nearest Usage & Limits segment. */
export const resolveUsageSegmentFromOffset = (offsetX: number, pageWidth: number): UsageInsightsSegment =>
  (fin(offsetX) && fin(pageWidth) && pageWidth > 0 && offsetX >= pageWidth / 2 ? 'limits' : 'overview');

/** Target horizontal pager scroll offset for a Usage & Limits segment. */
export const usageSegmentOffsetX = (segment: UsageInsightsSegment, pageWidth: number): number => (fin(pageWidth) && pageWidth > 0 && segment === 'limits' ? pageWidth : 0);

/** Blends the two tabs' vertical scroll positions across a horizontal swipe so OuterHeader collapse stays continuous. */
export function interpolateUsageHeaderScrollY(overviewY: number, limitsY: number, offsetX: number, pageWidth: number): number {
  const o = fin(overviewY) ? Math.max(0, overviewY) : 0, l = fin(limitsY) ? Math.max(0, limitsY) : 0;
  return !fin(offsetX) || !fin(pageWidth) || pageWidth <= 0 ? o : o + (l - o) * clampNum(offsetX / pageWidth, 0, 1);
}

/** Resolves a local x coordinate across `count` equally spaced slots with `gap` into a clamped slot index. */
export function resolveScrubSlotIndex(x: number, width: number, count: number, gap = 0): number | null {
  if (!fin(x) || !fin(width) || width <= 0 || count <= 0) return null;
  const g = Math.max(0, fin(gap) ? gap : 0), step = (width + g) / count;
  return step > 0 ? clampNum(Math.floor((x + g / 2) / step), 0, count - 1) : null;
}

/** Resolves a local (x, y) coordinate inside a heatmap grid; snaps across gaps and optionally clamps to edges during scrubbing. */
export function resolveHeatmapGridCell(x: number, y: number, cell: number, gap: number, columns: number, rows = 7, clamp = false): { column: number; row: number } | null {
  if (!fin(x) || !fin(y) || !fin(cell) || cell <= 0 || columns <= 0 || rows <= 0) return null;
  const g = Math.max(0, fin(gap) ? gap : 0), step = cell + g;
  if (step <= 0) return null;
  const col = Math.floor((x + g / 2) / step), row = Math.floor((y + g / 2) / step);
  return clamp ? { column: clampNum(col, 0, columns - 1), row: clampNum(row, 0, rows - 1) } : (col >= 0 && col < columns && row >= 0 && row < rows ? { column: col, row } : null);
}

/** Reads the heatmap cell at (column, row); when scrubbing across leading/trailing padding, snaps to the nearest non-null day in that week. */
export function resolveHeatmapWeekDay<T>(weeks: ReadonlyArray<ReadonlyArray<T | null>>, column: number, row: number, fallbackToColumn: boolean): T | null {
  const week = weeks[column];
  if (!week) return null;
  const exact = week[row] ?? null;
  if (exact !== null || !fallbackToColumn) return exact;
  let best: T | null = null, bestDist = Infinity;
  for (let i = 0; i < week.length; i++) if (week[i] != null && Math.abs(i - row) < bestDist) { bestDist = Math.abs(i - row); best = week[i]; }
  return best;
}

/** Per-series spend over the whole range, in series order; empty for the ungrouped `total` series. */
export function summarizeSeriesShares(buckets: readonly UsageAnalyticsBucket[], series: readonly UsageAnalyticsSeriesItem[]): UsageSeriesShare[] {
  if (!series.length || (series.length === 1 && series[0]?.key === 'total')) return [];
  const totals = series.map((item) => buckets.reduce((acc, b) => acc + (b.breakdown?.[item.key]?.costUsd ?? 0), 0)), grand = totals.reduce((a, b) => a + b, 0);
  return series.map((item, i) => ({ key: item.key, label: item.label, costUsd: totals[i] ?? 0, share: grand > 0 ? (totals[i] ?? 0) / grand : 0 }));
}

export function orderQuotaCards(results: ProviderResult[], preferences: UsageQuotaPreferences | null): QuotaCard[] {
  if (!preferences) return [];
  const visible = new Set(usageHeaderProviders(preferences, results)), order = stringIds(preferences.usageProviderOrder) ?? [], cards: QuotaCard[] = [];
  for (const result of results) {
    if (!result.configured || !visible.has(result.providerId)) continue;
    const rows = usageAccountRows(result), windows = rows.flatMap((row) => row.windows.map(([, w]) => w));
    if (result.ok && !result.usage?.accounts?.length && windows.length > 0 && windows.every((w) => w.valueLabel === '∞' && w.remainingPercent == null && w.usedPercent == null)) continue;
    const selectedModels = new Set(usageModelSelection(preferences, result));
    cards.push({
      id: result.providerId, result, rows,
      models: Object.entries(result.usage?.models ?? {}).filter(([id, m]) => selectedModels.has(id) && Object.keys(m.windows).length > 0),
      hasLowQuota: windows.some((w) => { const rem = clampUsagePercent(w.remainingPercent); return rem !== null && rem <= 20; }),
      isMagpie: result.source === 'magpie' || result.providerId.startsWith('magpie:'),
    });
  }
  return orderQuotaProviders(cards, [...order, ...QUOTA_PROVIDERS.map((p) => p.id), ...cards.filter((c) => c.isMagpie).map((c) => c.id)]);
}

export function buildUsageAnalyticsRequestPath(p: { range: UsageAnalyticsRange; groupBy: UsageAnalyticsGroupBy; provider: string | null; model: string | null; project: string | null; refresh?: boolean; tzOffsetMinutes?: number }): string {
  const s = new URLSearchParams({ range: p.range, groupBy: p.groupBy });
  for (const k of ['provider', 'model', 'project'] as const) if (p[k]) s.set(k, p[k]!);
  const local = new Date();
  if (p.range === 'today') local.setHours(0, 0, 0, 0);
  s.set('tzOffsetMinutes', String(p.tzOffsetMinutes ?? local.getTimezoneOffset()));
  if (p.refresh) s.set('refresh', '1');
  return `/api/usage/analytics?${s.toString()}`;
}

export const isUsageAnalyticsResponse = (v: unknown): v is UsageAnalyticsResponse =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v) && (v as Record<string, unknown>).summary && typeof (v as Record<string, unknown>).summary === 'object' && Array.isArray((v as Record<string, unknown>).buckets) && Array.isArray((v as Record<string, unknown>).heatmap));

let currentReadQuota: { identityKey: string; providers: Set<QuotaProviderId> } | undefined;

/** Single-owner NSH state controller for Usage Analytics + Subscription Limits. */
export function createUsageInsightsController(deps: UsageInsightsDependencies) {
  const transport = createLaneOwner({ request: deps.send, current: deps.current }), analyticsClient = createQueryClient({ maxEntries: 16 }), backfill = createTimeout();
  let active = false, disposed = false, requestSeq = 0;
  const { identityKey, cache, initialRange = '7d' } = deps;
  const midnight = createTimeout();
  const validRange = (range: UsageAnalyticsRange, data: UsageAnalyticsResponse | null | undefined) =>
    range === 'today' ? data?.meta?.range === 'today' && data.meta.startTs === new Date().setHours(0, 0, 0, 0) : data?.meta?.range !== 'today';
  const readAnalytics = (range: UsageAnalyticsRange, key: string) => {
    const data = cache?.readAnalytics(key);
    return data && validRange(range, data) ? data : null;
  };
  if (identityKey && currentReadQuota?.identityKey !== identityKey) currentReadQuota = { identityKey, providers: new Set() };
  const readProviders = identityKey && currentReadQuota ? currentReadQuota.providers : new Set<QuotaProviderId>();
  const initialQuota = cache?.quota?.read() ?? cache?.readQuota() ?? null;
  let cachedQuotaPrefs = initialQuota?.preferences ?? null, displayedQuotaPrefs = cachedQuotaPrefs;

  const usageOwner = createSettingsUsage({ send: deps.send, current: deps.current, directory: deps.directory, defaultsEnabled: false, displayClock: true, initialResults: initialQuota?.results, quotaCache: cache?.quota ?? undefined, now: deps.now, changed: updateUsage });
  const initialKey = buildUsageAnalyticsRequestPath({ range: initialRange, groupBy: 'provider', provider: null, model: null, project: null, tzOffsetMinutes: deps.tzOffsetMinutes });
  const initialLimitsMode = initialQuota?.preferences?.usageDisplayMode === 'usage' || initialQuota?.preferences?.usageDisplayMode === 'remaining'
    ? initialQuota.preferences.usageDisplayMode
    : 'remaining';
  const [store, setStore] = createStore<UsageInsightsState>({
    segment: 'overview', range: initialRange, groupBy: 'provider', provider: null, model: null, project: null,
    currency: deps.defaultCurrency ?? 'USD', limitsFilter: 'all', limitsDisplayMode: initialLimitsMode,
    analytics: readAnalytics(initialRange, initialKey), analyticsLoading: false, analyticsRefreshing: false, analyticsError: false,
    usage: usageOwner.state(), quotaCards: initialQuota ? orderQuotaCards(initialQuota.results, displayedQuotaPrefs) : [], hasUnreadLowQuota: false,
  });

  /** Identifies one analytics answer; the forced-refresh flag does not change what it answers. */
  const analyticsRequestKey = (refresh = false) => {
    const { range, groupBy, provider, model, project } = setStore.peek();
    return buildUsageAnalyticsRequestPath({ range, groupBy, provider, model, project, refresh, tzOffsetMinutes: deps.tzOffsetMinutes });
  };

  function publish(patch: Partial<UsageInsightsState>) {
    if (disposed) return;
    setStore(patch);
    const next = setStore.peek();
    deps.changed?.(next);
  }

  function updateQuotaAlerts(usage: UsageState, cards: QuotaCard[], segment: UsageInsightsSegment): boolean {
    const visible = active && segment === 'limits' && Boolean(transport.capture()?.current());
    let unread = false;
    for (const card of cards) {
      if (card.hasLowQuota) { if (visible) readProviders.add(card.id); else if (!readProviders.has(card.id)) unread = true; continue; }
      const { result } = card;
      if (!readProviders.has(card.id) || !result.ok || !result.usage || usage.errors[card.id] || (result.sourceId && usage.errors[result.sourceId])) continue;
      if (!card.rows.some((row) => row.stale || row.error)) readProviders.delete(card.id);
    }
    return unread;
  }

  function updateUsage(nextUsage: UsageState) {
    const cur = setStore.peek(), prefs = nextUsage.settings ?? cachedQuotaPrefs, cardsChanged = nextUsage.results !== cur.usage.results || prefs !== displayedQuotaPrefs;
    if (!cardsChanged && nextUsage === cur.usage) return;
    displayedQuotaPrefs = prefs;
    if (!cache?.quota && cardsChanged && prefs && nextUsage.results.length > 0) cache?.writeQuota({ results: nextUsage.results, preferences: { usageProviderOrder: stringIds(prefs.usageProviderOrder), usageDropdownProviders: stringIds(prefs.usageDropdownProviders), magpieHiddenProviders: stringIds(prefs.magpieHiddenProviders), usageSelectedModels: prefs.usageSelectedModels } });
    const quotaCards = cardsChanged ? orderQuotaCards(nextUsage.results, prefs) : cur.quotaCards;
    const hasUnreadLowQuota = cardsChanged || nextUsage.errors !== cur.usage.errors ? updateQuotaAlerts(nextUsage, quotaCards, cur.segment) : cur.hasUnreadLowQuota;
    const nextMode = nextUsage.settings?.usageDisplayMode;
    publish({ usage: nextUsage, quotaCards, hasUnreadLowQuota, ...(nextMode !== cur.usage.settings?.usageDisplayMode && (nextMode === 'usage' || nextMode === 'remaining') ? { limitsDisplayMode: nextMode } : {}) });
  }

  function scheduleBackfillPoll() {
    backfill.clear();
    const lane = transport.capture();
    if (active && !disposed && lane?.current() && setStore.peek().analytics?.meta?.backfilling) backfill.schedule(() => { if (active && !disposed && lane.current()) void fetchAnalytics(false); }, 4000);
  }

  function scheduleMidnight() {
    midnight.clear();
    if (!active || disposed || setStore.peek().range !== 'today') return;
    midnight.schedule(() => {
      requestSeq++;
      publish({ analytics: null, analyticsLoading: false, analyticsRefreshing: false });
      scheduleMidnight();
      void fetchAnalytics(false);
    }, new Date().setHours(24, 0, 0, 0) - Date.now());
  }

  // The dock writes the full today response before broadcasting its compact summary.
  const unsubscribeToday = identityKey && initialRange === 'today' ? subscribeUsageHeroSummary(summary => {
    if (!active || summary.identityKey !== identityKey) return;
    const cur = setStore.peek();
    if (cur.range !== 'today' || cur.provider || cur.model || cur.project) return;
    const cached = readAnalytics('today', analyticsRequestKey());
    if (cached && cached !== cur.analytics && cached.meta.generatedAt === summary.generatedAt) {
      publish({ analytics: cached, analyticsLoading: false, analyticsError: false });
    }
  }) : undefined;

  async function fetchAnalytics(forceRefresh: boolean): Promise<void> {
    const lane = disposed ? null : transport.capture();
    if (!lane?.current()) return;
    const seq = ++requestSeq, cur = setStore.peek(), requestKey = analyticsRequestKey();
    // A remembered answer for these exact parameters paints at once; the request below revalidates it.
    const cached = forceRefresh ? null : readAnalytics(cur.range, requestKey);
    const prior = validRange(cur.range, cur.analytics) ? cur.analytics : null;
    const analytics = cached ?? prior, isInitial = !analytics;
    publish({ analytics, analyticsLoading: isInitial, analyticsRefreshing: !isInitial });
    try {
      const raw = await lane.request(analyticsRequestKey(forceRefresh), 'GET');
      if (disposed || seq !== requestSeq || !lane.current()) return;
      if (!isUsageAnalyticsResponse(raw) || !validRange(cur.range, raw)) throw new Error('Invalid analytics response');
      const latest = setStore.peek().analytics;
      if (cur.range === 'today' && latest && latest !== analytics && latest.meta.generatedAt > raw.meta.generatedAt) {
        publish({ analyticsLoading: false, analyticsRefreshing: false });
        return;
      }
      cache?.writeAnalytics(requestKey, raw);
      // Mark this exact query fresh only after Host confirms it; cached paints never count as fresh.
      analyticsClient.setQueryData([requestKey], raw, true);
      publish({ analytics: raw, analyticsLoading: false, analyticsRefreshing: false, analyticsError: false });
      if (identityKey && !cur.provider && !cur.model && !cur.project && raw.meta?.range === cur.range) {
        const today = cur.range === 'today' ? summarizeUsageHero(identityKey, raw) : todayFromUsageBuckets(identityKey, raw);
        if (today) publishUsageHeroSummary(today);
      }
      scheduleBackfillPoll();
    } catch {
      if (disposed || seq !== requestSeq || !lane.current()) return;
      // Preserve prior analytics snapshot so fetch failure never masquerades as empty success.
      publish({ analyticsLoading: false, analyticsRefreshing: false, analyticsError: true });
    }
  }

  function setActive(nextActive: boolean) {
    if (disposed) return;
    active = nextActive; usageOwner.setActive(nextActive);
    scheduleMidnight();
    if (!nextActive) { backfill.clear(); return; }
    const cur = setStore.peek();
    if (cur.segment === 'limits' && cur.hasUnreadLowQuota) publish({ hasUnreadLowQuota: updateQuotaAlerts(cur.usage, cur.quotaCards, cur.segment) });
    const key = analyticsRequestKey();
    if (cur.range === 'today' && !cur.provider && !cur.model && !cur.project) {
      const cached = readAnalytics('today', key), summary = readCachedUsageHeroSummary(identityKey ?? null);
      if (cached && summary && cached.meta.generatedAt === summary.generatedAt && isUsageHeroSummaryFresh(summary)) {
        if (cur.analytics !== cached) publish({ analytics: cached, analyticsLoading: false, analyticsError: false });
        scheduleBackfillPoll();
        return;
      }
    }
    const expired = cur.analytics && !validRange(cur.range, cur.analytics);
    if (expired || (!(cur.analyticsLoading || cur.analyticsRefreshing) && (!cur.analytics || !analyticsClient.isFresh([key], ANALYTICS_STALE_MS)))) void fetchAnalytics(false);
    else scheduleBackfillPoll();
  }

  /** Fills a still-empty page once the durable cache has been read; Host answers already shown win. */
  function seedFromCache() {
    if (disposed || !cache) return;
    const cachedQuota = cache.quota?.read() ?? cache.readQuota();
    if (cachedQuota) { cachedQuotaPrefs ??= cachedQuota.preferences; usageOwner.seedResults(cachedQuota.results); updateUsage(usageOwner.state()); }
    const cur = setStore.peek(), cached = cur.analytics ? null : readAnalytics(cur.range, analyticsRequestKey());
    if (cached) publish({ analytics: cached, analyticsLoading: false, analyticsRefreshing: cur.analyticsLoading || cur.analyticsRefreshing });
  }

  function replaceLane(nextLane: SettingsRequestLane | null) {
    if (disposed) return;
    backfill.clear(); requestSeq += 1; analyticsClient.clear(); transport.replace(nextLane); usageOwner.replaceLane(nextLane);
    // A renewed lane to the same Host keeps showing its last answer while it revalidates.
    const cur = setStore.peek();
    publish({ analytics: nextLane ? readAnalytics(cur.range, analyticsRequestKey()) ?? (validRange(cur.range, cur.analytics) ? cur.analytics : null) : null, analyticsLoading: false, analyticsRefreshing: false, analyticsError: false });
    if (active && nextLane?.current()) void fetchAnalytics(false);
  }

  const updateFilter = (patch: Partial<Pick<UsageInsightsState, 'range' | 'groupBy' | 'provider' | 'model' | 'project'>>) => {
    const cur = setStore.peek();
    if (Object.entries(patch).every(([k, v]) => cur[k as keyof typeof patch] === v)) return;
    publish(patch);
    if (patch.range) scheduleMidnight();
    void fetchAnalytics(false);
  };
  const setField = <K extends 'currency' | 'limitsFilter' | 'limitsDisplayMode'>(key: K, value: UsageInsightsState[K]) => { if (setStore.peek()[key] !== value) publish({ [key]: value }); };

  return {
    store, state: () => setStore.peek(), setActive, seedFromCache, replaceLane, fetchAnalytics,
    refreshAll: async () => { if (!disposed) await Promise.allSettled([fetchAnalytics(true), usageOwner.refresh()]); },
    refreshQuota: () => usageOwner.refresh(), refreshMagpieItem: (target: MagpieRefreshTarget) => usageOwner.refreshMagpieItem(target),
    setSegment(segment: UsageInsightsSegment) { const cur = setStore.peek(); if (cur.segment !== segment) publish({ segment, hasUnreadLowQuota: updateQuotaAlerts(cur.usage, cur.quotaCards, segment) }); },
    setRange: (range: UsageAnalyticsRange) => updateFilter({ range }), setGroupBy: (groupBy: UsageAnalyticsGroupBy) => updateFilter({ groupBy }),
    setProvider: (provider: string | null) => updateFilter({ provider: provider || null }), setModel: (model: string | null) => updateFilter({ model: model || null }),
    setProject: (project: string | null) => updateFilter({ project: project || null }), resetFilters: () => updateFilter({ provider: null, model: null, project: null }),
    setCurrency: (currency: UsageAnalyticsCurrency) => setField('currency', currency), setLimitsFilter: (limitsFilter: UsageLimitsFilter) => setField('limitsFilter', limitsFilter),
    setLimitsDisplayMode: (mode: 'remaining' | 'usage') => setField('limitsDisplayMode', mode),
    dispose() { disposed = true; active = false; midnight.clear(); unsubscribeToday?.(); backfill.clear(); analyticsClient.clear(); transport.dispose(); usageOwner.dispose(); },
  };
}

const heroClient = createQueryClient({ maxEntries: 12 }), usageHeroListeners = new Set<(summary: UsageHeroSummary) => void>();

/** Only a complete local day-to-date suffix can replace the independent today read. */
function todayFromUsageBuckets(identityKey: string, { meta, buckets }: UsageAnalyticsResponse): UsageHeroSummary | null {
  const fetchedAt = Date.now(), startTs = new Date(fetchedAt).setHours(0, 0, 0, 0);
  if (meta.emptyReason === 'no_opencode_db' || !fin(meta.generatedAt) || meta.generatedAt < startTs || meta.startTs > startTs || meta.bucketGranularity === 'week') return null;
  const hourly = meta.bucketGranularity === 'hour', hour = 3_600_000;
  const count = hourly ? Math.floor((meta.generatedAt - startTs) / hour) + 1 : 1;
  if (count > buckets.length) return null;
  let costUsd = 0, totalTokens = 0;
  for (let i = 0; i < count; i++) {
    const bucket = buckets[buckets.length - count + i];
    if (bucket?.ts !== startTs + i * hour || !fin(bucket.totalCostUsd) || !fin(bucket.totalTokens)) return null;
    costUsd += bucket.totalCostUsd;
    totalTokens += bucket.totalTokens;
  }
  return { identityKey, startTs, generatedAt: meta.generatedAt, fetchedAt, hasAnalytics: true, costUsd, totalTokens };
}

/** Extract a compact, truthful today (since local midnight) spend summary for the circular Usage Tab orb. */
export function summarizeUsageHero(identityKey: string, analytics: UsageAnalyticsResponse | null, fetchedAt = Date.now()): UsageHeroSummary | null {
  if (analytics?.meta?.range !== 'today' || analytics.meta.startTs !== new Date().setHours(0, 0, 0, 0)
    || analytics.meta.emptyReason === 'no_opencode_db' || !Number.isFinite(analytics.summary?.costUsd)) return null;
  return { identityKey, startTs: analytics.meta.startTs, generatedAt: analytics.meta.generatedAt, fetchedAt, hasAnalytics: true, costUsd: analytics.summary.costUsd, totalTokens: analytics.summary.totalTokens };
}
export function readCachedUsageHeroSummary(identityKey: string | null): UsageHeroSummary | null {
  const summary = identityKey ? heroClient.getQueryData<UsageHeroSummary>([identityKey]) : null;
  return summary?.startTs === new Date().setHours(0, 0, 0, 0) ? summary : null;
}
export const isUsageHeroSummaryFresh = (summary: UsageHeroSummary | null, now = Date.now()): boolean => Boolean(summary && summary.startTs === new Date(now).setHours(0, 0, 0, 0) && now - summary.fetchedAt < USAGE_HERO_CACHE_TTL_MS);
export function publishUsageHeroSummary(summary: UsageHeroSummary): void {
  const previous = readCachedUsageHeroSummary(summary.identityKey);
  if (previous && previous.generatedAt > summary.generatedAt) return;
  heroClient.setQueryData([summary.identityKey], summary);
  for (const listener of usageHeroListeners) listener(summary);
}
export function subscribeUsageHeroSummary(listener: (summary: UsageHeroSummary) => void): () => void { usageHeroListeners.add(listener); return () => { usageHeroListeners.delete(listener); }; }

export interface NshRankedWindow {
  key: string;
  label: string;
  window: UsageWindow;
  remainingPercent: number | null;
  usedPercent: number | null;
}

export interface NshRankedProviderCard {
  result: ProviderResult;
  primaryWindows: NshRankedWindow[];
  accounts: NonNullable<NonNullable<ProviderResult['usage']>['accounts']>;
  modelCount: number;
  minRemainingPercent: number | null;
  hasLowQuota: boolean;
  isMagpie: boolean;
}

function collectRankedProviderWindows(result: ProviderResult): NshRankedWindow[] {
  const raw = result.usage?.windows ?? {};
  const entries = Object.entries(raw);
  if (entries.length > 0) {
    return entries.map(([key, win]) => ({
      key,
      label: win.label || key,
      window: win,
      remainingPercent: clampUsagePercent(win.remainingPercent),
      usedPercent: clampUsagePercent(win.usedPercent),
    }));
  }
  const accounts = result.usage?.accounts ?? [];
  if (accounts.length === 1) {
    return Object.entries(accounts[0].windows ?? {}).map(([key, win]) => ({
      key,
      label: win.label || key,
      window: win,
      remainingPercent: clampUsagePercent(win.remainingPercent),
      usedPercent: clampUsagePercent(win.usedPercent),
    }));
  }
  if (accounts.length > 1) {
    const tightest = new Map<string, NshRankedWindow>();
    for (const acc of accounts) {
      for (const [key, win] of Object.entries(acc.windows ?? {})) {
        const rem = clampUsagePercent(win.remainingPercent);
        const prev = tightest.get(key);
        if (!prev || (rem !== null && (prev.remainingPercent === null || rem < prev.remainingPercent))) {
          tightest.set(key, {
            key,
            label: win.label || key,
            window: win,
            remainingPercent: rem,
            usedPercent: clampUsagePercent(win.usedPercent),
          });
        }
      }
    }
    return [...tightest.values()];
  }
  return [];
}

/** Desktop compatibility wrapper: rank configured quota providers by least remaining % first. */
export function rankQuotaProviders(results: readonly ProviderResult[]): NshRankedProviderCard[] {
  const cards: NshRankedProviderCard[] = [];
  for (const result of results) {
    if (!result.configured) continue;
    const primaryWindows = collectRankedProviderWindows(result);
    const accounts = result.usage?.accounts ?? [];
    const unlimitedOnly = primaryWindows.length > 0
      && primaryWindows.every((w) => w.window.valueLabel === '∞' && w.remainingPercent === null && w.usedPercent === null)
      && accounts.length === 0;
    if (result.ok && unlimitedOnly) continue;

    let minRem: number | null = null;
    for (const w of primaryWindows) {
      if (w.remainingPercent !== null) {
        minRem = minRem === null ? w.remainingPercent : Math.min(minRem, w.remainingPercent);
      }
    }
    for (const acc of accounts) {
      for (const win of Object.values(acc.windows ?? {})) {
        const rem = clampUsagePercent(win.remainingPercent);
        if (rem !== null) {
          minRem = minRem === null ? rem : Math.min(minRem, rem);
        }
      }
    }

    cards.push({
      result,
      primaryWindows,
      accounts,
      modelCount: Object.keys(result.usage?.models ?? {}).length,
      minRemainingPercent: minRem,
      hasLowQuota: minRem !== null && minRem <= 20,
      isMagpie: result.source === 'magpie' || result.providerId.startsWith('magpie:'),
    });
  }

  cards.sort((a, b) => {
    if (a.minRemainingPercent !== null && b.minRemainingPercent !== null) {
      if (a.minRemainingPercent !== b.minRemainingPercent) {
        return a.minRemainingPercent - b.minRemainingPercent;
      }
    } else if (a.minRemainingPercent !== null) {
      return -1;
    } else if (b.minRemainingPercent !== null) {
      return 1;
    }
    return a.result.providerName.localeCompare(b.result.providerName);
  });

  return cards;
}

/** Choose balanced column count for horizontal quota window tiles inside a full-width card. */
export function resolveQuotaWindowColumns(windowCount: number, contentWidth: number): number {
  if (windowCount <= 1) return 1;
  if (windowCount === 2) return contentWidth >= 560 ? 2 : 1;
  if (windowCount === 3 || windowCount === 5 || windowCount === 6) {
    return contentWidth >= 780 ? 3 : contentWidth >= 560 ? 2 : 1;
  }
  if (windowCount === 4) return contentWidth >= 960 ? 4 : contentWidth >= 560 ? 2 : 1;
  return contentWidth >= 960 ? 4 : contentWidth >= 760 ? 3 : contentWidth >= 560 ? 2 : 1;
}

/** Partition quota windows into balanced horizontal rows for single-column desktop cards. */
export function partitionQuotaWindowRows<T>(items: readonly T[], contentWidth: number): T[][] {
  if (items.length === 0) return [];
  const cols = resolveQuotaWindowColumns(items.length, contentWidth);
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += cols) rows.push(items.slice(i, i + cols));
  return rows;
}
