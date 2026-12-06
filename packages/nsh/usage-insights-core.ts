import type { ProviderResult, QuotaProviderId, UsageWindows } from '../ui/src/types/quota';
import { orderQuotaProviders, QUOTA_PROVIDERS } from '../ui/src/lib/quota/providers';
import type {
  UsageAnalyticsBucket,
  UsageAnalyticsCurrency,
  UsageAnalyticsGroupBy,
  UsageAnalyticsRange,
  UsageAnalyticsResponse,
  UsageAnalyticsSeriesItem,
} from '../ui/src/types/usageAnalytics';
import { createSettingsLaneOwner, type SettingsRequest, type SettingsRequestLane } from './settings-protocol';
import {
  createSettingsUsage,
  magpieRefreshKey,
  resolveMagpieRefreshTarget,
  usageAccountRows,
  usageHeaderProviders,
  usageModelSelection,
  type MagpieRefreshTarget,
  type UsageState,
} from './settings-usage-core';

const USD_TO_CNY_RATE = 7.25;
const ANALYTICS_STALE_MS = 60_000;

export type UsageInsightsSegment = 'overview' | 'limits';
export type UsageLimitsFilter = 'all' | 'low' | 'magpie';

interface QuotaCard {
  id: QuotaProviderId;
  result: ProviderResult;
  rows: ReturnType<typeof usageAccountRows>;
  models: Array<[string, UsageWindows]>;
  hasLowQuota: boolean;
  isMagpie: boolean;
}

export interface UsageInsightsState {
  segment: UsageInsightsSegment;
  range: UsageAnalyticsRange;
  groupBy: UsageAnalyticsGroupBy;
  provider: string | null;
  model: string | null;
  project: string | null;
  currency: UsageAnalyticsCurrency;
  limitsFilter: UsageLimitsFilter;
  limitsDisplayMode: 'remaining' | 'usage';
  analytics: UsageAnalyticsResponse | null;
  analyticsLoading: boolean;
  analyticsRefreshing: boolean;
  analyticsError: boolean;
  usage: UsageState;
  quotaCards: QuotaCard[];
  hasUnreadLowQuota: boolean;
}

export function clampUsagePercent(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function formatInsightsCurrency(usd: number, currency: UsageAnalyticsCurrency): string {
  const safe = Number.isFinite(usd) ? usd : 0;
  const amount = currency === 'CNY' ? safe * USD_TO_CNY_RATE : safe;
  const symbol = currency === 'CNY' ? '¥' : '$';
  if (amount === 0) return `${symbol}0.00`;
  if (amount >= 1000) return `${symbol}${Math.round(amount).toLocaleString()}`;
  if (amount >= 100) return `${symbol}${amount.toFixed(1)}`;
  if (amount >= 0.01) return `${symbol}${amount.toFixed(2)}`;
  return `${symbol}${amount.toFixed(4)}`;
}

export function localeDefaultUsageCurrency(activeLocale: string): UsageAnalyticsCurrency {
  return /^zh\b/i.test(activeLocale) ? 'CNY' : 'USD';
}

/** An explicit in-page currency choice wins over the language default everywhere usage spend is shown. */
export function resolveUsageDisplayCurrency(activeLocale: string, preference: UsageAnalyticsCurrency | null | undefined): UsageAnalyticsCurrency {
  return preference === 'USD' || preference === 'CNY' ? preference : localeDefaultUsageCurrency(activeLocale);
}

/** Ultra-compact spend label (<=5 chars) sized cleanly for the 62pt circular Usage Tab orb. */
export function formatInsightsCompactOrbCurrency(usd: number, currency: UsageAnalyticsCurrency): string {
  const safe = Number.isFinite(usd) ? Math.max(0, usd) : 0;
  const amount = currency === 'CNY' ? safe * USD_TO_CNY_RATE : safe;
  const symbol = currency === 'CNY' ? '¥' : '$';
  const trim = (value: number) => value.toFixed(1).replace(/\.0$/, '');
  if (amount >= 1_000_000) return `${symbol}${trim(amount / 1_000_000)}M`;
  if (amount >= 9_950) return `${symbol}${Math.round(amount / 1000)}K`;
  if (amount >= 999.5) return `${symbol}${trim(amount / 1000)}K`;
  if (amount >= 9.95) return `${symbol}${Math.round(amount)}`;
  if (amount >= 0.05) return `${symbol}${trim(amount)}`;
  return `${symbol}0`;
}

export type UsageOrbTone = 'idle' | 'calm' | 'active' | 'warm' | 'peak';

/** Maps today's 24h USD spend to a semantic chromatic glass temperature tier for the circular Usage Tab orb. */
export function resolveUsageOrbTone(costUsd: number | null | undefined, hasAnalytics: boolean): UsageOrbTone {
  if (!hasAnalytics || typeof costUsd !== 'number' || !Number.isFinite(costUsd)) return 'idle';
  if (costUsd >= 650) return 'peak';
  if (costUsd >= 250) return 'warm';
  if (costUsd >= 50) return 'active';
  return 'calm';
}

export function formatInsightsCompact(value: number): string {
  const n = Number.isFinite(value) ? value : 0;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return Math.round(n).toLocaleString();
}

export function formatInsightsDelta(delta: number | null | undefined): string | null {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return null;
  if (delta === 0) return '0%';
  const rounded = Math.abs(delta) >= 100 ? Math.round(delta) : Number(delta.toFixed(1));
  return `${rounded > 0 ? '+' : ''}${rounded}%`;
}

export function formatInsightsShare(share: number): string {
  const pct = Math.max(0, Math.min(100, (Number.isFinite(share) ? share : 0) * 100));
  if (pct === 0) return '0%';
  if (pct < 1) return '<1%';
  return `${Math.round(pct)}%`;
}

/** Maps a horizontal pager scroll offset to the nearest Usage & Limits segment. */
export function resolveUsageSegmentFromOffset(offsetX: number, pageWidth: number): UsageInsightsSegment {
  if (!Number.isFinite(offsetX) || !Number.isFinite(pageWidth) || pageWidth <= 0) return 'overview';
  return offsetX >= pageWidth / 2 ? 'limits' : 'overview';
}

/** Target horizontal pager scroll offset for a Usage & Limits segment. */
export function usageSegmentOffsetX(segment: UsageInsightsSegment, pageWidth: number): number {
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return 0;
  return segment === 'limits' ? pageWidth : 0;
}

/** Blends the two tabs' vertical scroll positions across a horizontal swipe so OuterHeader collapse stays continuous. */
export function interpolateUsageHeaderScrollY(
  overviewY: number,
  limitsY: number,
  offsetX: number,
  pageWidth: number,
): number {
  const safeOverview = Number.isFinite(overviewY) ? Math.max(0, overviewY) : 0;
  const safeLimits = Number.isFinite(limitsY) ? Math.max(0, limitsY) : 0;
  if (!Number.isFinite(offsetX) || !Number.isFinite(pageWidth) || pageWidth <= 0) return safeOverview;
  const progress = Math.max(0, Math.min(1, offsetX / pageWidth));
  return safeOverview + (safeLimits - safeOverview) * progress;
}

/** Resolves a local x coordinate across `count` equally spaced slots with `gap` into a clamped slot index. */
export function resolveScrubSlotIndex(x: number, width: number, count: number, gap = 0): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0 || count <= 0) return null;
  const safeGap = Math.max(0, Number.isFinite(gap) ? gap : 0);
  const step = (width + safeGap) / count;
  if (step <= 0) return null;
  return Math.max(0, Math.min(count - 1, Math.floor((x + safeGap / 2) / step)));
}

/** Resolves a local (x, y) coordinate inside a heatmap grid; snaps across gaps and optionally clamps to edges during scrubbing. */
export function resolveHeatmapGridCell(
  x: number,
  y: number,
  cell: number,
  gap: number,
  columns: number,
  rows = 7,
  clamp = false,
): { column: number; row: number } | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(cell) || cell <= 0 || columns <= 0 || rows <= 0) return null;
  const safeGap = Math.max(0, Number.isFinite(gap) ? gap : 0);
  const step = cell + safeGap;
  if (step <= 0) return null;
  const rawCol = Math.floor((x + safeGap / 2) / step);
  const rawRow = Math.floor((y + safeGap / 2) / step);
  if (clamp) {
    return {
      column: Math.max(0, Math.min(columns - 1, rawCol)),
      row: Math.max(0, Math.min(rows - 1, rawRow)),
    };
  }
  if (rawCol < 0 || rawCol >= columns || rawRow < 0 || rawRow >= rows) return null;
  return { column: rawCol, row: rawRow };
}

/** Reads the heatmap cell at (column, row); when scrubbing across leading/trailing padding, snaps to the nearest non-null day in that week. */
export function resolveHeatmapWeekDay<T>(
  weeks: ReadonlyArray<ReadonlyArray<T | null>>,
  column: number,
  row: number,
  fallbackToColumn: boolean,
): T | null {
  const week = weeks[column];
  if (!week) return null;
  const exact = week[row] ?? null;
  if (exact !== null || !fallbackToColumn) return exact;
  let best: T | null = null;
  let bestDist = Infinity;
  for (let i = 0; i < week.length; i++) {
    const candidate = week[i];
    if (candidate === null || candidate === undefined) continue;
    const dist = Math.abs(i - row);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

export interface UsageSeriesShare {
  key: string;
  label: string;
  costUsd: number;
  share: number;
}

/** Per-series spend over the whole range, in series order; empty for the ungrouped `total` series. */
export function summarizeSeriesShares(buckets: readonly UsageAnalyticsBucket[], series: readonly UsageAnalyticsSeriesItem[]): UsageSeriesShare[] {
  if (series.length === 0 || (series.length === 1 && series[0]?.key === 'total')) return [];
  let grand = 0;
  const totals = series.map((item) => {
    let sum = 0;
    for (const bucket of buckets) sum += bucket.breakdown?.[item.key]?.costUsd ?? 0;
    grand += sum;
    return sum;
  });
  return series.map((item, index) => ({
    key: item.key,
    label: item.label,
    costUsd: totals[index] ?? 0,
    share: grand > 0 ? (totals[index] ?? 0) / grand : 0,
  }));
}

type UsageQuotaPreferences = Partial<Pick<NonNullable<UsageState['settings']>,
  'usageProviderOrder' | 'usageDropdownProviders' | 'magpieHiddenProviders' | 'usageSelectedModels'>>;

export function orderQuotaCards(results: ProviderResult[], preferences: UsageQuotaPreferences | null): QuotaCard[] {
  if (!preferences) return [];
  const visible = new Set(usageHeaderProviders(preferences, results));
  const savedOrder = preferences.usageProviderOrder;
  const order = Array.isArray(savedOrder) ? savedOrder.filter((id): id is string => typeof id === 'string') : [];
  const cards: QuotaCard[] = [];
  for (const result of results) {
    if (!result.configured || !visible.has(result.providerId)) continue;
    const rows = usageAccountRows(result);
    const windows = rows.flatMap((row) => row.windows.map(([, window]) => window));
    const unlimitedOnly = !result.usage?.accounts?.length && windows.length > 0
      && windows.every((window) => window.valueLabel === '∞' && window.remainingPercent == null && window.usedPercent == null);
    if (result.ok && unlimitedOnly) continue;

    const selectedModels = new Set(usageModelSelection(preferences, result));
    cards.push({
      id: result.providerId,
      result,
      rows,
      models: Object.entries(result.usage?.models ?? {}).filter(([id, model]) => selectedModels.has(id) && Object.keys(model.windows).length > 0),
      hasLowQuota: windows.some((window) => {
        const remaining = clampUsagePercent(window.remainingPercent);
        return remaining !== null && remaining <= 20;
      }),
      isMagpie: result.source === 'magpie' || result.providerId.startsWith('magpie:'),
    });
  }
  const defaults = [...QUOTA_PROVIDERS.map((provider) => provider.id), ...cards.filter((card) => card.isMagpie).map((card) => card.id)];
  return orderQuotaProviders(cards, [...order, ...defaults]);
}

export function buildUsageAnalyticsRequestPath(
  params: {
    range: UsageAnalyticsRange;
    groupBy: UsageAnalyticsGroupBy;
    provider: string | null;
    model: string | null;
    project: string | null;
    refresh?: boolean;
    tzOffsetMinutes?: number;
  },
): string {
  const search = new URLSearchParams();
  search.set('range', params.range);
  search.set('groupBy', params.groupBy);
  if (params.provider) search.set('provider', params.provider);
  if (params.model) search.set('model', params.model);
  if (params.project) search.set('project', params.project);
  const tz = typeof params.tzOffsetMinutes === 'number'
    ? params.tzOffsetMinutes
    : new Date().getTimezoneOffset();
  search.set('tzOffsetMinutes', String(tz));
  if (params.refresh) search.set('refresh', '1');
  return `/api/usage/analytics?${search.toString()}`;
}

function isValidAnalyticsResponse(value: unknown): value is UsageAnalyticsResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return Boolean(
    candidate.summary
    && typeof candidate.summary === 'object'
    && Array.isArray(candidate.buckets)
    && Array.isArray(candidate.heatmap),
  );
}

export interface UsageInsightsDependencies {
  send: SettingsRequest;
  current: () => boolean;
  directory?: string;
  changed?: (next: UsageInsightsState) => void;
  tzOffsetMinutes?: number;
  identityKey?: string;
  defaultCurrency?: UsageAnalyticsCurrency;
  /** Last successful answers for this Host, painted first and then revalidated. */
  cache?: UsageInsightsCache;
}

export interface UsageInsightsCache {
  readAnalytics(requestKey: string): UsageAnalyticsResponse | null;
  writeAnalytics(requestKey: string, analytics: UsageAnalyticsResponse): void;
  readQuota(): UsageQuotaSnapshot | null;
  writeQuota(snapshot: UsageQuotaSnapshot): void;
}

export interface UsageQuotaSnapshot {
  results: ProviderResult[];
  preferences: UsageQuotaPreferences | null;
}

let currentReadQuota: { identityKey: string; providers: Set<QuotaProviderId> } | undefined;

/** Single-owner NSH state controller for Usage Analytics + Subscription Limits. */
export function createUsageInsightsController(dependencies: UsageInsightsDependencies) {
  const transport = createSettingsLaneOwner(dependencies.send, dependencies.current);
  let active = false;
  let disposed = false;
  let requestSeq = 0;
  let backfillTimer: ReturnType<typeof setTimeout> | undefined;
  // The answer this controller confirmed with the Host; cached paints do not count.
  let confirmed: { key: string; at: number } | null = null;
  const identityKey = dependencies.identityKey;
  if (identityKey && currentReadQuota?.identityKey !== identityKey) {
    currentReadQuota = { identityKey, providers: new Set() };
  }
  const readProviders = identityKey && currentReadQuota ? currentReadQuota.providers : new Set<QuotaProviderId>();
  const cache = dependencies.cache;
  const initialQuota = cache?.readQuota();
  let cachedQuotaPreferences = initialQuota?.preferences ?? null;
  let displayedQuotaPreferences = cachedQuotaPreferences;

  const usageOwner = createSettingsUsage({
    send: dependencies.send,
    current: dependencies.current,
    directory: dependencies.directory,
    defaultsEnabled: false,
    displayClock: true,
    initialResults: initialQuota?.results,
    changed: updateUsage,
  });

  let state: UsageInsightsState = {
    segment: 'overview',
    range: '7d',
    groupBy: 'provider',
    provider: null,
    model: null,
    project: null,
    currency: dependencies.defaultCurrency ?? 'USD',
    limitsFilter: 'all',
    limitsDisplayMode: 'remaining',
    analytics: null,
    analyticsLoading: false,
    analyticsRefreshing: false,
    analyticsError: false,
    usage: usageOwner.state(),
    quotaCards: initialQuota ? orderQuotaCards(initialQuota.results, displayedQuotaPreferences) : [],
    hasUnreadLowQuota: false,
  };
  state.analytics = cache?.readAnalytics(analyticsRequestKey()) ?? null;

  function updateUsage(nextUsage: UsageState) {
    const preferences = nextUsage.settings ?? cachedQuotaPreferences;
    const cardsChanged = nextUsage.results !== state.usage.results || preferences !== displayedQuotaPreferences;
    if (!cardsChanged && nextUsage === state.usage) return;

    displayedQuotaPreferences = preferences;
    if (cardsChanged && preferences && nextUsage.results.length > 0) {
      const { usageProviderOrder, usageDropdownProviders, magpieHiddenProviders, usageSelectedModels } = preferences;
      const ids = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : undefined;
      cache?.writeQuota({
        results: nextUsage.results,
        preferences: {
          usageProviderOrder: ids(usageProviderOrder),
          usageDropdownProviders: ids(usageDropdownProviders),
          magpieHiddenProviders: ids(magpieHiddenProviders),
          usageSelectedModels,
        },
      });
    }

    const quotaCards = cardsChanged ? orderQuotaCards(nextUsage.results, preferences) : state.quotaCards;
    const hasUnreadLowQuota = cardsChanged || nextUsage.errors !== state.usage.errors
      ? updateQuotaAlerts(nextUsage, quotaCards, state.segment)
      : state.hasUnreadLowQuota;
    const nextMode = nextUsage.settings?.usageDisplayMode;
    publish({
      usage: nextUsage, quotaCards, hasUnreadLowQuota,
      ...(nextMode !== state.usage.settings?.usageDisplayMode && (nextMode === 'usage' || nextMode === 'remaining')
        ? { limitsDisplayMode: nextMode } : {}),
    });
  }

  /** Identifies one analytics answer; the forced-refresh flag does not change what it answers. */
  function analyticsRequestKey(forceRefresh = false) {
    return buildUsageAnalyticsRequestPath({
      range: state.range,
      groupBy: state.groupBy,
      provider: state.provider,
      model: state.model,
      project: state.project,
      refresh: forceRefresh,
      tzOffsetMinutes: dependencies.tzOffsetMinutes,
    });
  }

  function updateQuotaAlerts(usage: UsageState, cards: QuotaCard[], segment: UsageInsightsSegment): boolean {
    const visible = active && segment === 'limits' && transport.capture()?.current();
    let unread = false;
    for (const card of cards) {
      if (card.hasLowQuota) {
        if (visible) readProviders.add(card.id);
        else if (!readProviders.has(card.id)) unread = true;
        continue;
      }
      const { result } = card;
      if (!readProviders.has(card.id) || !result.ok || !result.usage) continue;
      if (usage.errors[card.id] || (result.sourceId && usage.errors[result.sourceId])) continue;
      if (!card.rows.some((row) => row.stale || row.error)) readProviders.delete(card.id);
    }
    return unread;
  }

  function publish(patch: Partial<UsageInsightsState>) {
    if (disposed) return;
    state = { ...state, ...patch };
    if (identityKey && patch.analytics !== undefined && state.range === '24h' && !state.provider && !state.model && !state.project) {
      const nextSummary = summarizeUsageHero(identityKey, state.analytics);
      if (nextSummary) publishUsageHeroSummary(nextSummary);
    }
    dependencies.changed?.(state);
  }

  function clearBackfillTimer() {
    if (backfillTimer !== undefined) {
      clearTimeout(backfillTimer);
      backfillTimer = undefined;
    }
  }

  function scheduleBackfillPoll() {
    clearBackfillTimer();
    if (!active || disposed || !state.analytics?.meta?.backfilling) return;
    const lane = transport.capture();
    if (!lane?.current()) return;
    backfillTimer = setTimeout(() => {
      backfillTimer = undefined;
      if (!active || disposed || !lane.current()) return;
      void fetchAnalytics(false);
    }, 4000);
  }

  async function fetchAnalytics(forceRefresh: boolean): Promise<void> {
    if (disposed) return;
    const lane = transport.capture();
    if (!lane?.current()) return;

    const seq = ++requestSeq;
    const requestKey = analyticsRequestKey();
    // A remembered answer for these exact parameters paints at once; the request below revalidates it.
    const cached = forceRefresh ? null : cache?.readAnalytics(requestKey) ?? null;
    const shown = cached ?? state.analytics;
    const isInitial = shown === null;
    publish({
      ...(cached && cached !== state.analytics ? { analytics: cached } : {}),
      analyticsLoading: isInitial,
      analyticsRefreshing: !isInitial,
    });

    const path = analyticsRequestKey(forceRefresh);

    try {
      const raw = await lane.request(path, 'GET');
      if (disposed || seq !== requestSeq || !lane.current()) return;
      if (!isValidAnalyticsResponse(raw)) {
        throw new Error('Invalid analytics response');
      }
      cache?.writeAnalytics(requestKey, raw);
      confirmed = { key: requestKey, at: Date.now() };
      publish({
        analytics: raw,
        analyticsLoading: false,
        analyticsRefreshing: false,
        analyticsError: false,
      });
      scheduleBackfillPoll();
    } catch {
      if (disposed || seq !== requestSeq || !lane.current()) return;
      // Preserve prior analytics snapshot so fetch failure never masquerades as empty success.
      publish({
        analyticsLoading: false,
        analyticsRefreshing: false,
        analyticsError: true,
      });
    }
  }

  function setActive(nextActive: boolean) {
    if (disposed) return;
    active = nextActive;
    usageOwner.setActive(nextActive);
    if (!nextActive) {
      clearBackfillTimer();
      return;
    }
    if (state.segment === 'limits' && state.hasUnreadLowQuota) {
      publish({ hasUnreadLowQuota: updateQuotaAlerts(state.usage, state.quotaCards, state.segment) });
    }
    const inFlight = state.analyticsLoading || state.analyticsRefreshing;
    const stale = confirmed?.key !== analyticsRequestKey() || Date.now() - confirmed.at > ANALYTICS_STALE_MS;
    if (!inFlight && (!state.analytics || stale)) {
      void fetchAnalytics(false);
    } else {
      scheduleBackfillPoll();
    }
  }

  /** Fills a still-empty page once the durable cache has been read; Host answers already shown win. */
  function seedFromCache() {
    if (disposed || !cache) return;
    const cachedQuota = cache.readQuota();
    if (cachedQuota) {
      cachedQuotaPreferences ??= cachedQuota.preferences;
      usageOwner.seedResults(cachedQuota.results);
      updateUsage(usageOwner.state());
    }
    if (state.analytics) return;
    const cached = cache.readAnalytics(analyticsRequestKey());
    if (cached) publish({ analytics: cached, analyticsLoading: false, analyticsRefreshing: state.analyticsLoading || state.analyticsRefreshing });
  }

  function replaceLane(nextLane: SettingsRequestLane | null) {
    if (disposed) return;
    clearBackfillTimer();
    requestSeq += 1;
    confirmed = null;
    transport.replaceLane(nextLane);
    usageOwner.replaceLane(nextLane);
    // A renewed lane to the same Host keeps showing its last answer while it revalidates.
    publish({
      analytics: nextLane ? state.analytics ?? cache?.readAnalytics(analyticsRequestKey()) ?? null : null,
      analyticsLoading: false,
      analyticsRefreshing: false,
      analyticsError: false,
    });
    if (active && nextLane?.current()) {
      void fetchAnalytics(false);
    }
  }

  async function refreshAll(): Promise<void> {
    if (disposed) return;
    await Promise.allSettled([
      fetchAnalytics(true),
      refreshQuota(),
    ]);
  }

  function refreshQuota(): Promise<void> {
    return usageOwner.refresh();
  }

  function refreshMagpieItem(target: MagpieRefreshTarget): Promise<boolean> {
    return usageOwner.refreshMagpieItem(target);
  }

  function setSegment(segment: UsageInsightsSegment) {
    if (state.segment === segment) return;
    publish({ segment, hasUnreadLowQuota: updateQuotaAlerts(state.usage, state.quotaCards, segment) });
  }

  function setRange(range: UsageAnalyticsRange) {
    if (state.range === range) return;
    publish({ range });
    void fetchAnalytics(false);
  }

  function setGroupBy(groupBy: UsageAnalyticsGroupBy) {
    if (state.groupBy === groupBy) return;
    publish({ groupBy });
    void fetchAnalytics(false);
  }

  function setProvider(provider: string | null) {
    const normalized = provider || null;
    if (state.provider === normalized) return;
    publish({ provider: normalized });
    void fetchAnalytics(false);
  }

  function setModel(model: string | null) {
    const normalized = model || null;
    if (state.model === normalized) return;
    publish({ model: normalized });
    void fetchAnalytics(false);
  }

  function setProject(project: string | null) {
    const normalized = project || null;
    if (state.project === normalized) return;
    publish({ project: normalized });
    void fetchAnalytics(false);
  }

  function resetFilters() {
    if (!state.provider && !state.model && !state.project) return;
    publish({ provider: null, model: null, project: null });
    void fetchAnalytics(false);
  }

  function setCurrency(currency: UsageAnalyticsCurrency) {
    if (state.currency === currency) return;
    publish({ currency });
  }

  function setLimitsFilter(limitsFilter: UsageLimitsFilter) {
    if (state.limitsFilter === limitsFilter) return;
    publish({ limitsFilter });
  }

  function setLimitsDisplayMode(limitsDisplayMode: 'remaining' | 'usage') {
    if (state.limitsDisplayMode === limitsDisplayMode) return;
    publish({ limitsDisplayMode });
  }

  function dispose() {
    disposed = true;
    active = false;
    clearBackfillTimer();
    usageOwner.dispose();
  }

  return {
    state: () => state,
    setActive,
    seedFromCache,
    replaceLane,
    refreshAll,
    refreshQuota,
    refreshMagpieItem,
    fetchAnalytics,
    setSegment,
    setRange,
    setGroupBy,
    setProvider,
    setModel,
    setProject,
    resetFilters,
    setCurrency,
    setLimitsFilter,
    setLimitsDisplayMode,
    dispose,
  };
}

export interface UsageHeroSummary {
  identityKey: string;
  fetchedAt: number;
  hasAnalytics: boolean;
  costUsd: number;
  totalTokens: number;
}

const USAGE_HERO_CACHE_TTL_MS = 60_000;
const usageHeroCache = new Map<string, UsageHeroSummary>();
const usageHeroListeners = new Set<(summary: UsageHeroSummary) => void>();

export { magpieRefreshKey, resolveMagpieRefreshTarget, type MagpieRefreshTarget };

export function isUsageAnalyticsResponse(value: unknown): value is UsageAnalyticsResponse {
  return isValidAnalyticsResponse(value);
}

/** Extract a compact, truthful 24h spend summary for the circular Usage Tab orb. */
export function summarizeUsageHero(
  identityKey: string,
  analytics: UsageAnalyticsResponse | null,
  fetchedAt = Date.now(),
): UsageHeroSummary | null {
  const hasAnalytics = Boolean(analytics && analytics.meta.emptyReason !== 'no_opencode_db');
  if (!hasAnalytics) return null;

  return {
    identityKey,
    fetchedAt,
    hasAnalytics: true,
    costUsd: analytics!.summary.costUsd,
    totalTokens: analytics!.summary.totalTokens,
  };
}

export function readCachedUsageHeroSummary(identityKey: string | null): UsageHeroSummary | null {
  if (!identityKey) return null;
  return usageHeroCache.get(identityKey) ?? null;
}

export function isUsageHeroSummaryFresh(summary: UsageHeroSummary | null, now = Date.now()): boolean {
  return Boolean(summary && now - summary.fetchedAt < USAGE_HERO_CACHE_TTL_MS);
}

export function publishUsageHeroSummary(summary: UsageHeroSummary): void {
  usageHeroCache.set(summary.identityKey, summary);
  if (usageHeroCache.size > 12) {
    const oldest = usageHeroCache.keys().next().value;
    if (oldest !== undefined) usageHeroCache.delete(oldest);
  }
  for (const listener of usageHeroListeners) listener(summary);
}

export function subscribeUsageHeroSummary(listener: (summary: UsageHeroSummary) => void): () => void {
  usageHeroListeners.add(listener);
  return () => { usageHeroListeners.delete(listener); };
}
