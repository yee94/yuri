import type { ProviderResult, UsageWindow } from '../ui/src/types/quota';
type QuotaAccount = NonNullable<NonNullable<ProviderResult['usage']>['accounts']>[number];
import type {
  UsageAnalyticsCurrency,
  UsageAnalyticsGroupBy,
  UsageAnalyticsRange,
  UsageAnalyticsResponse,
} from '../ui/src/types/usageAnalytics';
import { createSettingsLaneOwner, type SettingsRequest, type SettingsRequestLane } from './settings-protocol';
import { createSettingsUsage, type UsageState } from './settings-usage-core';

const USD_TO_CNY_RATE = 7.25;

export type UsageInsightsSegment = 'overview' | 'limits';
export type UsageLimitsFilter = 'all' | 'low' | 'magpie';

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
  accounts: QuotaAccount[];
  modelCount: number;
  minRemainingPercent: number | null;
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

function collectProviderWindows(result: ProviderResult): NshRankedWindow[] {
  const raw = result.usage?.windows ?? {};
  const entries = Object.entries(raw);
  const accounts = result.usage?.accounts ?? [];
  if (entries.length > 0) {
    const mapped = entries.map(([key, win]) => ({
      key,
      label: win.label || key,
      window: win,
      remainingPercent: clampUsagePercent(win.remainingPercent),
      usedPercent: clampUsagePercent(win.usedPercent),
    }));
    // For multi-account providers whose aggregated windows flatten duplicate labels across accounts,
    // keep the tightest (lowest remaining %) window per label in the card summary; every account's
    // full breakdown remains accessible under "Show N accounts".
    if (accounts.length > 1) {
      const byLabel = new Map<string, NshRankedWindow>();
      for (const item of mapped) {
        const prev = byLabel.get(item.label);
        if (
          !prev
          || (item.remainingPercent !== null
            && (prev.remainingPercent === null || item.remainingPercent < prev.remainingPercent))
        ) {
          byLabel.set(item.label, item);
        }
      }
      return [...byLabel.values()];
    }
    return mapped;
  }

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
        const label = win.label || key;
        const prev = tightest.get(label);
        if (!prev || (rem !== null && (prev.remainingPercent === null || rem < prev.remainingPercent))) {
          tightest.set(label, {
            key,
            label,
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

/** Rank configured quota providers by least remaining % first (urgency-first). */
export function rankQuotaProviders(results: readonly ProviderResult[]): NshRankedProviderCard[] {
  const cards: NshRankedProviderCard[] = [];
  for (const result of results) {
    if (!result.configured) continue;
    const primaryWindows = collectProviderWindows(result);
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
}

/** Single-owner NSH state controller for Usage Analytics + Subscription Limits. */
export function createUsageInsightsController(dependencies: UsageInsightsDependencies) {
  const transport = createSettingsLaneOwner(dependencies.send, dependencies.current);
  let active = false;
  let disposed = false;
  let requestSeq = 0;
  let backfillTimer: ReturnType<typeof setTimeout> | undefined;
  let limitsModeTouchedByUser = false;

  const usageOwner = createSettingsUsage({
    send: dependencies.send,
    current: dependencies.current,
    directory: dependencies.directory,
    defaultsEnabled: false,
    displayClock: true,
    changed: (nextUsage) => {
      const serverMode = nextUsage.settings?.usageDisplayMode;
      const nextMode = !limitsModeTouchedByUser && (serverMode === 'usage' || serverMode === 'remaining')
        ? serverMode
        : state.limitsDisplayMode;
      publish({ usage: nextUsage, limitsDisplayMode: nextMode });
    },
  });

  let state: UsageInsightsState = {
    segment: 'overview',
    range: '7d',
    groupBy: 'provider',
    provider: null,
    model: null,
    project: null,
    currency: 'USD',
    limitsFilter: 'all',
    limitsDisplayMode: 'remaining',
    analytics: null,
    analyticsLoading: false,
    analyticsRefreshing: false,
    analyticsError: false,
    usage: usageOwner.state(),
  };

  function publish(patch: Partial<UsageInsightsState>) {
    if (disposed) return;
    state = { ...state, ...patch };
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
    const isInitial = state.analytics === null;
    publish({
      analyticsLoading: isInitial,
      analyticsRefreshing: !isInitial,
    });

    const path = buildUsageAnalyticsRequestPath({
      range: state.range,
      groupBy: state.groupBy,
      provider: state.provider,
      model: state.model,
      project: state.project,
      refresh: forceRefresh,
      tzOffsetMinutes: dependencies.tzOffsetMinutes,
    });

    try {
      const raw = await lane.request(path, 'GET');
      if (disposed || seq !== requestSeq || !lane.current()) return;
      if (!isValidAnalyticsResponse(raw)) {
        throw new Error('Invalid analytics response');
      }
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
    if (!state.analytics && !state.analyticsLoading) {
      void fetchAnalytics(false);
    } else {
      scheduleBackfillPoll();
    }
  }

  function replaceLane(nextLane: SettingsRequestLane | null) {
    if (disposed) return;
    clearBackfillTimer();
    requestSeq += 1;
    transport.replaceLane(nextLane);
    usageOwner.replaceLane(nextLane);
    publish({
      analytics: null,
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
      usageOwner.refresh(true),
    ]);
  }

  function setSegment(segment: UsageInsightsSegment) {
    if (state.segment === segment) return;
    publish({ segment });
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
    limitsModeTouchedByUser = true;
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
    replaceLane,
    refreshAll,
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
