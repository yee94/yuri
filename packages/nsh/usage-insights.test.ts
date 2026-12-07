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
  formatInsightsCurrency,
  rankQuotaProviders,
} from './usage-insights-core';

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

  it('sorts quota providers by urgency (lowest remaining % first)', () => {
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
        providerId: 'gemini',
        providerName: 'Gemini',
        ok: true,
        configured: false,
        fetchedAt: 1,
        usage: null,
      },
    ];

    const ranked = rankQuotaProviders(results);
    expect(ranked.map((c) => c.result.providerId)).toEqual(['claude', 'openai']);
    expect(ranked[0].hasLowQuota).toBe(true);
    expect(ranked[1].hasLowQuota).toBe(false);
  });

  it('deduplicates multi-account summary windows by label keeping the tightest remaining %', () => {
    const ranked = rankQuotaProviders([
      {
        providerId: 'magpie:antigravity',
        providerName: 'Antigravity',
        source: 'magpie',
        ok: true,
        configured: true,
        fetchedAt: 1,
        usage: {
          windows: {
            'a1:gemini': { label: 'Gemini · 7 days', usedPercent: 14, remainingPercent: 86, windowSeconds: 604800, resetAfterSeconds: 86400, resetAt: null, resetAtFormatted: null, resetAfterFormatted: '1d' },
            'a2:gemini': { label: 'Gemini · 7 days', usedPercent: 100, remainingPercent: 0, windowSeconds: 604800, resetAfterSeconds: 86400, resetAt: null, resetAtFormatted: null, resetAfterFormatted: '1d' },
            'a1:claude': { label: 'Claude · 5 hours', usedPercent: 20, remainingPercent: 80, windowSeconds: 18000, resetAfterSeconds: 3600, resetAt: null, resetAtFormatted: null, resetAfterFormatted: '1h' },
          },
          accounts: [
            { id: 'a1', name: 'acct-1', windows: {} },
            { id: 'a2', name: 'acct-2', windows: {} },
          ],
        },
      },
    ]);
    expect(ranked).toHaveLength(1);
    expect(ranked[0].primaryWindows.map((w) => [w.label, w.remainingPercent])).toEqual([
      ['Gemini · 7 days', 0],
      ['Claude · 5 hours', 80],
    ]);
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
    });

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

    // Manual limits display-mode toggle must persist across subsequent quota updates
    controller.setLimitsDisplayMode('usage');
    expect(controller.state().limitsDisplayMode).toBe('usage');
    controller.setLimitsDisplayMode('remaining');
    await controller.refreshAll();
    expect(controller.state().limitsDisplayMode).toBe('remaining');

    controller.dispose();
  });
});
