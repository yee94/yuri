import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderResult } from '../ui/src/types/quota';
import type { UsageAnalyticsResponse } from '../ui/src/types/usageAnalytics';
import {
  buildUsageAnalyticsRequestPath,
  createUsageInsightsController,
  formatInsightsCompact,
  formatInsightsCompactOrbCurrency,
  formatInsightsCurrency,
  orderQuotaCards,
  publishUsageHeroSummary,
  readCachedUsageHeroSummary,
  resolveUsageDisplayCurrency,
  resolveUsageOrbTone,
  summarizeSeriesShares,
  summarizeUsageHero,
} from './usage-insights-core';
import { usageResult, usageWindow } from './settings-usage-fixture-data';

const root = path.dirname(fileURLToPath(import.meta.url));

function makeAnalytics(costUsd = 14.25): UsageAnalyticsResponse {
  const now = Date.UTC(2026, 4, 10, 12, 0, 0);
  return {
    summary: {
      costUsd,
      totalTokens: 2_400_000,
      inputTokens: 600_000,
      outputTokens: 200_000,
      reasoningTokens: 50_000,
      cacheReadTokens: 1_500_000,
      cacheWriteTokens: 50_000,
      cacheHitRate: 0.71,
      sessions: 10,
      turns: 55,
      errors: 0,
      avgTokensPerTurn: 43636,
      avgCostPerSession: 1.425,
      activeDays: 18,
      currentStreakDays: 4,
      longestStreakDays: 8,
    },
    previousPeriod: {
      costUsd: 10,
      totalTokens: 1_800_000,
      sessions: 8,
      turns: 40,
      costDeltaPct: 42.5,
      tokensDeltaPct: 33.3,
      sessionsDeltaPct: 25,
      turnsDeltaPct: 37.5,
    },
    buckets: [
      {
        ts: now,
        label: '5/10',
        totalCostUsd: costUsd,
        totalTokens: 2_400_000,
        inputTokens: 600_000,
        outputTokens: 200_000,
        reasoningTokens: 50_000,
        cacheReadTokens: 1_500_000,
        cacheWriteTokens: 50_000,
        sessions: 10,
        turns: 55,
        breakdown: { claude: { costUsd, tokens: 2_400_000, sessions: 10, turns: 55 } },
      },
    ],
    series: [{ key: 'claude', label: 'Claude' }],
    providers: [],
    models: [],
    projects: [],
    heatmap: [],
    availableFilters: { providers: [], models: [], projects: [] },
    meta: {
      range: '7d',
      groupBy: 'provider',
      bucketGranularity: 'day',
      startTs: now - 6 * 86400_000,
      endTs: now + 3600_000,
      sourcesCount: 1,
      lastSyncedAt: now,
      backfilling: false,
      backfillEarliestTs: now - 30 * 86400_000,
      emptyReason: null,
      generatedAt: now,
    },
  };
}

describe('NSH usage-insights core & Settings entry', () => {
  it('places usage-insights directly below instances (切换实例) in SETTINGS_ENTRIES', () => {
    const source = readFileSync(path.join(root, 'settings.tsx'), 'utf8');
    const entriesBlock = source.match(/export const SETTINGS_ENTRIES[\s\S]*?\];/)?.[0] ?? '';
    const pages = [...entriesBlock.matchAll(/page:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(pages[0]).toBe('instances');
    expect(pages[1]).toBe('usage-insights');
  });

  it('uses the saved header order and preserves account boundaries and low quota indicators', () => {
    const results: ProviderResult[] = [
      {
        providerId: 'openai',
        providerName: 'OpenAI',
        ok: true,
        configured: true,
        fetchedAt: 1,
        usage: { windows: { '5h': { usedPercent: 20, remainingPercent: 80, windowSeconds: 18000, resetAfterSeconds: 3600, resetAt: null, resetAtFormatted: null, resetAfterFormatted: '1h' } } },
      },
      {
        providerId: 'claude',
        providerName: 'Claude',
        ok: true,
        configured: true,
        fetchedAt: 1,
        usage: { windows: { '5h': { usedPercent: 92, remainingPercent: 8, windowSeconds: 18000, resetAfterSeconds: 1800, resetAt: null, resetAtFormatted: null, resetAfterFormatted: '30m' } } },
      },
      {
        providerId: 'google',
        providerName: 'Gemini',
        ok: true,
        configured: false,
        fetchedAt: 1,
        usage: null,
      },
    ];

    const windows = { '5h': usageWindow({ remainingPercent: 10, usedPercent: 90 }) };
    const account = { id: 'first', name: 'First', user: '', plan: '', kind: '', from: '', balance: '', readAt: null, stale: false, windows };
    results.push(usageResult({
      providerId: 'magpie:host:claude', source: 'magpie',
      usage: { windows: { flattened: usageWindow() }, accounts: [account, { ...account, id: 'second', name: 'Second' }] },
    }));
    const cards = orderQuotaCards(results, ['openai', 'magpie:host:claude', 'claude']);
    expect(cards.map((card) => card.id)).toEqual(['openai', 'magpie:host:claude', 'claude']);
    expect(cards.map((card) => card.hasLowQuota)).toEqual([false, true, true]);
    expect(cards[1].rows.map((row) => [row.name, row.windows[0][0]])).toEqual([['First', '5h'], ['Second', '5h']]);
    expect(orderQuotaCards(results, undefined).map((card) => card.id)).toEqual(['claude', 'magpie:host:claude', 'openai']);
  });

  it('clears the unread dot on viewing Limits, keeps it read on reopen, and rearms after recovery', async () => {
    let remainingPercent = 12;
    let failQuota = false;
    const send = vi.fn(async (path: string) => {
      if (path.startsWith('/api/usage/analytics')) return makeAnalytics();
      if (path === '/api/config/settings') return { usageDisplayMode: 'usage' };
      if (path.startsWith('/api/quota/magpie')) return { sources: [] };
      if (path === '/api/quota/claude') {
        if (failQuota) throw new Error('quota offline');
        return usageResult({ providerId: 'claude', usage: { windows: { '5h': usageWindow({ remainingPercent }) } } });
      }
      return usageResult({ providerId: path.split('/').at(-1) as ProviderResult['providerId'], configured: false });
    });
    const open = (identityKey: string) => {
      const controller = createUsageInsightsController({ send, current: () => true, identityKey });
      controller.setActive(true);
      return controller;
    };
    const first = open('fixture-instance');
    await first.refreshAll();
    expect(first.state().hasUnreadLowQuota).toBe(true);
    first.setSegment('limits');
    expect(first.state().hasUnreadLowQuota).toBe(false);
    expect(first.state().quotaCards[0].hasLowQuota).toBe(true);
    first.setLimitsDisplayMode('remaining');
    await first.refreshAll();
    expect(first.state().limitsDisplayMode).toBe('remaining');
    first.dispose();

    const reopened = open('fixture-instance');
    await reopened.refreshAll();
    expect(reopened.state().hasUnreadLowQuota).toBe(false);
    failQuota = true;
    await reopened.refreshAll();
    expect(reopened.state().hasUnreadLowQuota).toBe(false);
    failQuota = false;
    remainingPercent = 80;
    await reopened.refreshAll();
    remainingPercent = 12;
    await reopened.refreshAll();
    expect(reopened.state().hasUnreadLowQuota).toBe(true);
    reopened.setSegment('limits');
    reopened.dispose();

    const other = open('other-instance');
    await other.refreshAll();
    expect(other.state().hasUnreadLowQuota).toBe(true);
    other.dispose();
  });

  it('fetches analytics with filters and preserves prior data when a refresh fails', async () => {
    let failAnalytics = false;
    const requestedPaths: string[] = [];
    const send = vi.fn(async (reqPath: string) => {
      requestedPaths.push(reqPath);
      if (reqPath.startsWith('/api/usage/analytics')) {
        if (failAnalytics) throw new Error('network error');
        return makeAnalytics(reqPath.includes('range=30d') ? 45.0 : 14.25);
      }
      if (reqPath.startsWith('/api/config/settings')) return {};
      if (reqPath.startsWith('/api/quota/providers')) return { providers: [] };
      if (reqPath.startsWith('/api/quota/magpie')) return { results: [], sources: [] };
      return {};
    });

    const controller = createUsageInsightsController({
      send,
      current: () => true,
      tzOffsetMinutes: -480,
      defaultCurrency: 'CNY',
    });

    expect(controller.state().currency).toBe('CNY');
    controller.setCurrency('USD');
    expect(controller.state().currency).toBe('USD');

    controller.setActive(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.state().analytics?.summary.costUsd).toBe(14.25);
    expect(controller.state().analyticsError).toBe(false);

    // Changing range triggers a new filtered request
    controller.setRange('30d');
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.state().analytics?.summary.costUsd).toBe(45.0);
    expect(requestedPaths.some((p) => p.includes('range=30d') && p.includes('tzOffsetMinutes=-480'))).toBe(true);

    // Failed refresh sets analyticsError=true while preserving the last successful snapshot
    failAnalytics = true;
    await controller.fetchAnalytics(true);
    expect(controller.state().analyticsError).toBe(true);
    expect(controller.state().analytics?.summary.costUsd).toBe(45.0);

    // Formatting helpers
    expect(formatInsightsCurrency(10, 'USD')).toBe('$10.00');
    expect(formatInsightsCurrency(10, 'CNY')).toBe('¥72.50');
    expect(formatInsightsCompact(2_400_000)).toBe('2.4M');
    expect(buildUsageAnalyticsRequestPath({
      range: '7d',
      groupBy: 'model',
      provider: 'claude',
      model: null,
      project: '/repo/app',
      tzOffsetMinutes: 0,
    })).toContain('provider=claude');

    controller.dispose();
  });

  it('paints the remembered analytics and quota first, then revalidates without a loading state', async () => {
    const analytics = new Map<string, UsageAnalyticsResponse>();
    let quota: ProviderResult[] | null = [usageResult({ providerId: 'claude', usage: { windows: { '5h': usageWindow({ remainingPercent: 60 }) } } })];
    const cache = {
      readAnalytics: (key: string) => analytics.get(key) ?? null,
      writeAnalytics: (key: string, value: UsageAnalyticsResponse) => { analytics.set(key, value); },
      readQuota: () => quota,
      writeQuota: (results: ProviderResult[]) => { quota = results; },
    };
    const key = (range: '7d' | '30d') => buildUsageAnalyticsRequestPath({ range, groupBy: 'provider', provider: null, model: null, project: null, tzOffsetMinutes: 0 });
    analytics.set(key('7d'), makeAnalytics(3));
    analytics.set(key('30d'), makeAnalytics(30));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const send = vi.fn(async (reqPath: string) => {
      if (reqPath.startsWith('/api/usage/analytics')) {
        await gate;
        return makeAnalytics(reqPath.includes('range=30d') ? 31 : 4);
      }
      if (reqPath === '/api/config/settings') return {};
      if (reqPath.startsWith('/api/quota/magpie')) return { sources: [] };
      return usageResult({ providerId: reqPath.split('/').at(-1) as ProviderResult['providerId'], configured: false });
    });

    const controller = createUsageInsightsController({ send, current: () => true, tzOffsetMinutes: 0, cache });
    expect(controller.state().analytics?.summary.costUsd).toBe(3);
    expect(controller.state().quotaCards.map((card) => card.id)).toEqual(['claude']);

    controller.setActive(true);
    expect(controller.state().analyticsLoading).toBe(false);
    expect(controller.state().analyticsRefreshing).toBe(true);

    controller.setRange('30d');
    expect(controller.state().analytics?.summary.costUsd).toBe(30);
    expect(controller.state().analyticsLoading).toBe(false);

    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.state().analytics?.summary.costUsd).toBe(31);
    expect(analytics.get(key('30d'))?.summary.costUsd).toBe(31);
    controller.dispose();
  });

  it('fills an empty page once the durable cache arrives, but never over a Host answer', () => {
    let cached: UsageAnalyticsResponse | null = null;
    const cache = { readAnalytics: () => cached, writeAnalytics: () => {}, readQuota: () => null, writeQuota: () => {} };
    const controller = createUsageInsightsController({ send: async () => new Promise(() => {}), current: () => true, cache });
    expect(controller.state().analytics).toBeNull();
    cached = makeAnalytics(9);
    controller.seedFromCache();
    expect(controller.state().analytics?.summary.costUsd).toBe(9);
    cached = makeAnalytics(1);
    controller.seedFromCache();
    expect(controller.state().analytics?.summary.costUsd).toBe(9);
    controller.dispose();
  });

  it('summarizes 24h spend for the circular Usage Tab orb and isolates cache by Host identity', () => {
    const analytics = makeAnalytics(440);
    const summary = summarizeUsageHero('host-a', analytics, 1_000);
    expect(summary).toEqual({
      identityKey: 'host-a',
      fetchedAt: 1_000,
      hasAnalytics: true,
      costUsd: 440,
      totalTokens: 2_400_000,
    });

    publishUsageHeroSummary(summary!);
    expect(readCachedUsageHeroSummary('host-a')?.costUsd).toBe(440);
    expect(readCachedUsageHeroSummary('host-other')).toBeNull();

    // High daily spend abbreviation across all tiers (always <= 5 chars)
    expect(formatInsightsCompactOrbCurrency(0, 'CNY')).toBe('¥0');
    expect(formatInsightsCompactOrbCurrency(0.5, 'USD')).toBe('$0.5');
    expect(formatInsightsCompactOrbCurrency(26.84, 'CNY')).toBe('¥195');
    expect(formatInsightsCompactOrbCurrency(440, 'CNY')).toBe('¥3.2K');
    expect(formatInsightsCompactOrbCurrency(1_800, 'CNY')).toBe('¥13K');
    expect(formatInsightsCompactOrbCurrency(440, 'USD')).toBe('$440');
    expect(formatInsightsCompactOrbCurrency(1_800, 'USD')).toBe('$1.8K');
    expect(formatInsightsCompactOrbCurrency(210_000, 'CNY')).toBe('¥1.5M');

    const bucket = (ts: number, breakdown: Record<string, number>) => ({
      ts, label: String(ts), totalCostUsd: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, sessions: 0, turns: 0,
      breakdown: Object.fromEntries(Object.entries(breakdown).map(([key, costUsd]) => [key, { costUsd, tokens: 0, sessions: 0, turns: 0 }])),
    });
    const shares = summarizeSeriesShares(
      [bucket(1, { anthropic: 3, openai: 1 }), bucket(2, { anthropic: 3 })],
      [{ key: 'anthropic', label: 'Anthropic' }, { key: 'openai', label: 'OpenAI' }],
    );
    expect(shares.map((item) => [item.key, item.costUsd, item.share])).toEqual([['anthropic', 6, 6 / 7], ['openai', 1, 1 / 7]]);
    expect(summarizeSeriesShares([bucket(1, { total: 5 })], [{ key: 'total', label: 'Total' }])).toEqual([]);

    // The in-page currency choice overrides the language default for the orb too.
    expect(resolveUsageDisplayCurrency('en-US', null)).toBe('USD');
    expect(resolveUsageDisplayCurrency('zh-CN', null)).toBe('CNY');
    expect(resolveUsageDisplayCurrency('en-US', 'CNY')).toBe('CNY');
    expect(resolveUsageDisplayCurrency('zh-TW', 'USD')).toBe('USD');

    expect(resolveUsageOrbTone(null, false)).toBe('idle');
    expect(resolveUsageOrbTone(0, true)).toBe('calm');
    expect(resolveUsageOrbTone(49.9, true)).toBe('calm');
    expect(resolveUsageOrbTone(50, true)).toBe('active');
    expect(resolveUsageOrbTone(249.9, true)).toBe('active');
    expect(resolveUsageOrbTone(440, true)).toBe('warm');
    expect(resolveUsageOrbTone(650, true)).toBe('peak');
    expect(resolveUsageOrbTone(1_800, true)).toBe('peak');
  });
});
