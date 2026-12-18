import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';

const testNsh = vi.hoisted(() => ({ rt: null as ReturnType<typeof createTestNshRuntime> | null }));
const getRt = () => (testNsh.rt ??= createTestNshRuntime());

vi.mock('nsh', () => ({
  signal: (...args: unknown[]) => (getRt().signal as (...a: unknown[]) => unknown)(...args),
  computed: (...args: unknown[]) => (getRt().computed as (...a: unknown[]) => unknown)(...args),
  effect: (...args: unknown[]) => (getRt().effect as (...a: unknown[]) => unknown)(...args),
  batch: (...args: unknown[]) => (getRt().batch as (...a: unknown[]) => unknown)(...args),
  untracked: (...args: unknown[]) => (getRt().untracked as (...a: unknown[]) => unknown)(...args),
  cleanup: (...args: unknown[]) => (getRt().cleanup as (...a: unknown[]) => unknown)(...args),
  lifecycle: () => getRt().lifecycle(),
  host: { on: (...args: unknown[]) => (getRt().host.on as (...a: unknown[]) => unknown)(...args) },
  Storage: {
    getItem: (key: string) => getRt().Storage.getItem(key),
    setItem: (key: string, value: string) => getRt().Storage.setItem(key, value),
    removeItem: (key: string) => getRt().Storage.removeItem(key),
  },
}));
vi.mock('./state', () => ({ app: { connection: () => null, runtimeScope: () => null }, epoch: () => 0, captureHostOperation: () => ({ scope: null, generation: 0, current: () => false, request: async () => ({}) }) }));
vi.mock('./confirm-dialog', () => ({ showNativeConfirm: async () => ({ action: 'cancel' }) }));
vi.mock('./runtime', () => ({ observeRemoteEvents: () => () => {} }));

import type { ProviderResult } from '../ui/src/types/quota';
import type { UsageAnalyticsResponse } from '../ui/src/types/usageAnalytics';
import {
  buildUsageAnalyticsRequestPath,
  createUsageInsightsController,
  formatInsightsCompact,
  formatInsightsCompactOrbCurrency,
  formatInsightsCurrency,
  interpolateUsageHeaderScrollY,
  magpieRefreshKey,
  orderQuotaCards,
  partitionQuotaWindowRows,
  publishUsageHeroSummary,
  readCachedUsageHeroSummary,
  resolveHeatmapGridCell,
  resolveHeatmapWeekDay,
  resolveMagpieRefreshTarget,
  resolveQuotaWindowColumns,
  resolveScrubSlotIndex,
  resolveUsageDisplayCurrency,
  resolveUsageOrbTone,
  resolveUsageSegmentFromOffset,
  summarizeSeriesShares,
  summarizeUsageHero,
  usageSegmentOffsetX,
  type UsageQuotaSnapshot,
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
  it('keeps usage visibility under general in SETTINGS_ENTRIES without duplicating usage-insights', () => {
    const source = readFileSync(path.join(root, 'settings-entries.ts'), 'utf8');
    const entriesBlock = source.match(/(?:const ENTRY_SPECS|export const SETTINGS_ENTRIES)[\s\S]*?\];/)?.[0] ?? '';
    const pages = [...entriesBlock.matchAll(/(?:page:\s*|\[)'([^']+)'/g)].map((m) => m[1]);
    expect(pages).toContain('usage');
    expect(pages).not.toContain('usage-insights');
  });

  it('uses the saved header order and preserves account boundaries and low quota indicators', () => {
    const results: ProviderResult[] = [
      {
        providerId: 'codex',
        providerName: 'Codex',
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
    const cards = orderQuotaCards(results, { usageProviderOrder: ['codex', 'magpie:host:claude', 'claude'] });
    expect(cards.map((card) => card.id)).toEqual(['codex', 'magpie:host:claude', 'claude']);
    expect(cards.map((card) => card.hasLowQuota)).toEqual([false, true, true]);
    expect(cards[1].rows.map((row) => [row.name, row.windows[0][0]])).toEqual([['First', '5h'], ['Second', '5h']]);
    expect(orderQuotaCards(results, {}).map((card) => card.id)).toEqual(['claude', 'codex', 'magpie:host:claude']);
  });

  it('applies Settings visibility to cached and refreshed quota cards, models and low quota alerts', async () => {
    const window = usageWindow({ remainingPercent: 8, usedPercent: 92 });
    const claude = usageResult({ providerId: 'claude', usage: { windows: { '5h': window } } });
    const google = usageResult({ providerId: 'google', usage: {
      windows: { daily: usageWindow({ remainingPercent: 60 }) },
      models: { shown: { windows: { daily: window } }, hidden: { windows: { daily: window } } },
    } });
    const magpie = usageResult({ providerId: 'magpie:host:claude', source: 'magpie', sourceId: 'host', usage: claude.usage });
    let settings = { usageDropdownProviders: ['google'], magpieHiddenProviders: [magpie.providerId], usageSelectedModels: { google: ['shown'] } };
    let quota: UsageQuotaSnapshot = { results: [claude, google, magpie], preferences: settings };
    const cache = {
      readAnalytics: () => null, writeAnalytics: () => {},
      readQuota: () => quota,
      writeQuota: (snapshot: UsageQuotaSnapshot) => { quota = snapshot; },
    };
    const send = vi.fn(async (path: string) => {
      if (path.startsWith('/api/usage/analytics')) return makeAnalytics();
      if (path === '/api/config/settings') return settings;
      if (path.startsWith('/api/quota/magpie')) return { sources: [{ id: 'host', identified: true, results: [magpie] }] };
      if (path === '/api/quota/claude') return claude;
      if (path === '/api/quota/google') return google;
      return usageResult({ providerId: path.split('/').at(-1) as ProviderResult['providerId'], configured: false });
    });
    const controller = createUsageInsightsController({ send, current: () => true, cache, directory: '/fixture' });
    const cardIds = () => controller.state().quotaCards.map(card => card.id);
    expect(cardIds()).toEqual(['google']);
    expect(controller.state().quotaCards[0].models.map(([id]) => id)).toEqual(['shown']);
    controller.setActive(true);
    await controller.refreshQuota();
    expect(cardIds()).toEqual(['google']);
    expect(controller.state().hasUnreadLowQuota).toBe(false);
    expect(quota.results).toContain(claude);

    settings = { usageDropdownProviders: ['google', 'claude'], magpieHiddenProviders: [], usageSelectedModels: { google: [] } };
    send.mockClear();
    const refresh = controller.refreshQuota();
    expect(controller.state().usage.refreshing).toBe(true);
    expect(cardIds()).toEqual(['google']);
    await Promise.all([refresh, controller.refreshQuota()]);
    expect(send.mock.calls.filter(([path]) => path === '/api/config/settings')).toHaveLength(1);
    expect(send.mock.calls.map(([path]) => path).filter(path => path.startsWith('/api/quota/magpie'))).toEqual(['/api/quota/magpie?refresh=1&directory=%2Ffixture']);
    expect(send.mock.calls.some(([path]) => path.startsWith('/api/usage/analytics'))).toBe(false);
    expect(cardIds()).toEqual(['claude', 'google', magpie.providerId]);
    expect(controller.state().quotaCards.find(card => card.id === 'google')?.models).toEqual([]);
    expect(controller.state().hasUnreadLowQuota).toBe(true);
    expect(controller.state().usage.refreshing).toBe(false);
    controller.dispose();

    quota = { ...quota, preferences: null };
    const legacy = createUsageInsightsController({ send, current: () => true, cache });
    expect(legacy.state().quotaCards).toEqual([]);
    legacy.setActive(true);
    await legacy.refreshQuota();
    expect(legacy.state().quotaCards.map(card => card.id)).toEqual(['claude', 'google', magpie.providerId]);
    legacy.dispose();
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
    let quota: UsageQuotaSnapshot | null = {
      results: [usageResult({ providerId: 'claude', usage: { windows: { '5h': usageWindow({ remainingPercent: 60 }) } } })],
      preferences: {},
    };
    const cache = {
      readAnalytics: (key: string) => analytics.get(key) ?? null,
      writeAnalytics: (key: string, value: UsageAnalyticsResponse) => { analytics.set(key, value); },
      readQuota: () => quota,
      writeQuota: (snapshot: UsageQuotaSnapshot) => { quota = snapshot; },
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

  it('opens mobile Today from the dock, shares live totals and discards yesterday at midnight', async () => {
    vi.useFakeTimers();
    const midnight = new Date(2026, 11, 12).getTime(), id = 'today-page';
    vi.setSystemTime(midnight - 1000);
    const response = (cost: number) => {
      const data = makeAnalytics(cost);
      data.meta = { ...data.meta, range: 'today', startTs: new Date().setHours(0, 0, 0, 0), generatedAt: Date.now(), bucketGranularity: 'hour' };
      return data;
    };
    let cached = response(12);
    publishUsageHeroSummary(summarizeUsageHero(id, cached)!);
    const reads: string[] = [];
    const controller = createUsageInsightsController({
      identityKey: id, initialRange: 'today', current: () => true,
      send: async path => {
        if (!path.startsWith('/api/usage/analytics')) return {};
        reads.push(path);
        return response(Date.now() < midnight ? 18 : 0);
      },
      cache: { readAnalytics: key => key.includes('range=today') ? cached : null, writeAnalytics: (_, data) => { cached = data; }, readQuota: () => null, writeQuota: () => {} },
    });
    try {
      controller.setActive(true);
      expect(controller.state().range).toBe('today');
      expect(controller.state().analytics?.summary.costUsd).toBe(12);
      expect(reads).toHaveLength(0);
      cached = response(15);
      publishUsageHeroSummary(summarizeUsageHero(id, cached)!);
      expect(controller.state().analytics?.summary.costUsd).toBe(15);
      await controller.fetchAnalytics(true);
      expect(readCachedUsageHeroSummary(id)?.costUsd).toBe(18);
      await vi.advanceTimersByTimeAsync(1000);
      expect(reads).toHaveLength(2);
      expect(reads.every(path => path.includes('range=today'))).toBe(true);
      expect(controller.state().analytics?.summary.costUsd).toBe(0);
      expect(readCachedUsageHeroSummary(id)?.costUsd).toBe(0);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });

  it('keeps the local-day orb amount when refreshing rolling 24h details', async () => {
    const identityKey = 'rolling-test', today = makeAnalytics(12), rolling = makeAnalytics(240);
    today.meta.range = 'today';
    today.meta.startTs = new Date().setHours(0, 0, 0, 0);
    rolling.meta.range = '24h';
    publishUsageHeroSummary(summarizeUsageHero(identityKey, today)!);
    const controller = createUsageInsightsController({ identityKey, current: () => true, send: async () => rolling });
    controller.setRange('24h');
    await controller.fetchAnalytics(true);
    expect(controller.state().analytics?.summary.costUsd).toBe(240);
    expect(readCachedUsageHeroSummary(identityKey)?.costUsd).toBe(12);
    controller.dispose();
  });

  it('updates the orb from midnight through the current hour only on unfiltered live detail reads', async () => {
    vi.useFakeTimers();
    const id = 'detail-day', midnight = new Date(2026, 11, 12).getTime(), hour = 3_600_000;
    vi.setSystemTime(midnight + 3 * hour + 19 * 60_000);
    const data = makeAnalytics(422);
    data.meta = { ...data.meta, range: '24h', bucketGranularity: 'hour', startTs: midnight - 20 * hour, endTs: midnight + 4 * hour, generatedAt: Date.now() };
    data.buckets = Array.from({ length: 24 }, (_, i) => ({ ...data.buckets[0], ts: data.meta.startTs + i * hour, totalCostUsd: i < 20 ? 18.65 : [9, 12, 24, 4][i - 20], totalTokens: 100 }));
    const controller = createUsageInsightsController({ identityKey: id, current: () => true, send: async () => data });
    try {
      controller.setRange('24h');
      await controller.fetchAnalytics(true);
      expect(readCachedUsageHeroSummary(id)).toMatchObject({ costUsd: 49, totalTokens: 400 });
      controller.setProvider('filtered');
      data.buckets[23].totalCostUsd = 0;
      await controller.fetchAnalytics(true);
      expect(readCachedUsageHeroSummary(id)?.costUsd).toBe(49);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });

  it('rejects yesterday’s persisted today response and retires a fresh summary at midnight', () => {
    vi.useFakeTimers();
    try {
      const midnight = new Date(2026, 11, 12).getTime(), yesterday = makeAnalytics(240);
      vi.setSystemTime(midnight - 1000);
      yesterday.meta.range = 'today';
      yesterday.meta.startTs = new Date().setHours(0, 0, 0, 0);
      publishUsageHeroSummary(summarizeUsageHero('overnight', yesterday)!);
      vi.setSystemTime(midnight);
      expect(readCachedUsageHeroSummary('overnight')).toBeNull();
      expect(summarizeUsageHero('overnight', yesterday, 0)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('reloads the visible orb at midnight even with an outstanding request from yesterday', async () => {
    const core = await import('./usage-insights-core'), kit = await import('./kit');
    const midnight = new Date(2026, 11, 12).getTime(), id = 'midnight-flight';
    const yesterday = makeAnalytics(240), today = makeAnalytics(0);
    yesterday.meta.range = today.meta.range = 'today';
    yesterday.meta.startTs = new Date(2026, 11, 11).getTime();
    today.meta.startTs = midnight;
    let finish!: (value: UsageAnalyticsResponse) => void;
    const pending = new Promise<UsageAnalyticsResponse>(resolve => { finish = resolve; });
    const request = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(today), write = vi.fn();
    const cleanups: Array<() => void> = [];
    const modules: Record<string, unknown> = {
      nsh: { nativeComponent: () => 'Glass', platform: { os: 'ios', version: '26' }, reduceMotion: () => true, colorScheme: () => 'dark',
        cleanup: (fn: () => void) => cleanups.push(fn), computed: (fn: unknown) => fn, effect: (fn: () => void) => fn(), untracked: (fn: () => unknown) => fn(), token: () => '' },
      './kit': { ...kit, createActive: (fn: unknown) => fn }, './usage-insights-core': core,
      './state': { app: { connection: () => id, online: () => true, runtimeScope: () => 1 }, epoch: () => 1, captureHostOperation: () => ({ current: () => true, request }) },
      './usage-insights-cache': { usageHostCacheKey: () => id, loadUsageInsightsCache: async () => {}, readCachedUsageAnalytics: () => yesterday, writeCachedUsageAnalytics: write },
      './usage-currency': { loadUsageCurrencyPreference: () => {}, usageDisplayCurrency: () => 'USD' }, './i18n': { t: () => '' },
    };
    const exports = {} as typeof import('./usage-dock-bar');
    vi.useFakeTimers();
    try {
      vi.setSystemTime(midnight - 1000);
      vm.runInNewContext(ts.transpileModule(readFileSync(path.join(root, 'usage-dock-bar.tsx'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
      }).outputText, { exports, Date, jsx: () => null, If: 'If', Each: 'Each', require: (key: string) => modules[key] ?? {} });
      exports.UsageDockBar({ active: true, selected: false, onSelect: () => {} });
      await vi.advanceTimersByTimeAsync(999);
      expect(readCachedUsageHeroSummary(id)?.costUsd).toBe(240);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(301);
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1][0]).toContain('range=today');
      finish(yesterday);
      await vi.advanceTimersByTimeAsync(0);
      expect(readCachedUsageHeroSummary(id)?.costUsd).toBe(0);
      expect(write).toHaveBeenCalledTimes(1);
      const later = makeAnalytics(9);
      later.meta = { ...today.meta, generatedAt: Date.now() + 60_000 };
      request.mockResolvedValue(later);
      await vi.advanceTimersByTimeAsync(60_300);
      expect(request).toHaveBeenCalledTimes(3);
      expect(readCachedUsageHeroSummary(id)?.costUsd).toBe(9);
      publishUsageHeroSummary(summarizeUsageHero(id, today)!);
      expect(readCachedUsageHeroSummary(id)?.costUsd).toBe(9);
    } finally { cleanups.forEach(fn => fn()); vi.useRealTimers(); }
  });

  it('summarizes today’s spend for the circular Usage Tab orb and isolates cache by Host identity', () => {
    const analytics = makeAnalytics(440);
    analytics.meta.range = 'today';
    analytics.meta.startTs = new Date().setHours(0, 0, 0, 0);
    const summary = summarizeUsageHero('host-a', analytics, 1_000);
    expect(summary).toEqual({
      identityKey: 'host-a',
      startTs: analytics.meta.startTs,
      generatedAt: analytics.meta.generatedAt,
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

  it('refreshes a single Magpie account on demand without refreshing siblings, handles failures and Host switches', async () => {
    const aliceOld = usageWindow({ usedPercent: 75, remainingPercent: 25 });
    const bobOld = usageWindow({ usedPercent: 30, remainingPercent: 70 });
    const agyInitial = usageResult({
      providerId: 'magpie:gw:agy-tui',
      providerName: 'Antigravity (agy TUI) · Magpie',
      source: 'magpie',
      sourceId: 'gw',
      upstreamProviderId: 'agy-tui',
      fetchedAt: 100,
      usage: {
        windows: { 'Alice · 5h': aliceOld, 'Bob · 5h': bobOld },
        accounts: [
          { id: 'alice-id', name: 'Alice', user: 'alice@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 100, stale: true, manualRefresh: true, windows: { '0:5h': aliceOld } },
          { id: 'bob-id', name: 'Bob', user: 'bob@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 100, stale: false, windows: { '0:5h': bobOld } },
        ],
      },
    });
    const codexInitial = usageResult({
      providerId: 'magpie:gw:codex',
      providerName: 'Codex · Magpie',
      source: 'magpie',
      sourceId: 'gw',
      upstreamProviderId: 'codex',
      usage: { windows: { '5h': usageWindow({ usedPercent: 10, remainingPercent: 90 }) } },
    });

    expect(resolveMagpieRefreshTarget(agyInitial, { user: '', manualRefresh: true })).toBeNull();
    expect(resolveMagpieRefreshTarget(agyInitial, agyInitial.usage!.accounts![1])).toBeNull();
    expect(resolveMagpieRefreshTarget(codexInitial)).toBeNull();
    const aliceTarget = resolveMagpieRefreshTarget(agyInitial, agyInitial.usage!.accounts![0])!;
    expect(aliceTarget).toEqual({ sourceId: 'gw', provider: 'agy-tui', user: 'alice@example.com' });

    let releaseRefresh!: () => void;
    let failNext = false;
    let agyListResult = agyInitial;
    const send = vi.fn(async (reqPath: string, method = 'GET', body?: unknown) => {
      if (reqPath.startsWith('/api/usage/analytics')) return makeAnalytics();
      if (reqPath === '/api/config/settings') return {};
      if (reqPath === '/api/quota/magpie/refresh' && method === 'POST') {
        await new Promise<void>((resolve) => { releaseRefresh = resolve; });
        if (failNext) throw new Error('Magpie is unavailable');
        const payload = body as { sourceId: string; provider: string; user?: string; directory?: string };
        const freshWindow = usageWindow({ usedPercent: 18, remainingPercent: 82 });
        return {
          sourceId: payload.sourceId,
          provider: payload.provider,
          user: payload.user ?? '',
          result: {
            ...agyInitial,
            fetchedAt: 250,
            usage: {
              windows: { 'Alice · 5h': freshWindow },
              accounts: [
                { id: 'alice-id', name: 'Alice', user: 'alice@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 250, stale: false, windows: { '0:5h': freshWindow } },
              ],
            },
          },
        };
      }
      if (reqPath.startsWith('/api/quota/magpie')) {
        return { sources: [{ id: 'gw', identified: true, results: [agyListResult, codexInitial] }] };
      }
      return usageResult({ providerId: reqPath.split('/').at(-1) as ProviderResult['providerId'], configured: false });
    });

    const controller = createUsageInsightsController({ send, current: () => true, directory: '/fixture' });
    controller.setActive(true);
    await controller.refreshQuota();
    send.mockClear();

    const firstFlight = controller.refreshMagpieItem(aliceTarget);
    expect(controller.state().usage.refreshingItems[magpieRefreshKey(aliceTarget)]).toBe(true);
    // Deduplicates duplicate clicks for the same account while in flight.
    const dupFlight = controller.refreshMagpieItem(aliceTarget);
    await vi.waitFor(() => expect(releaseRefresh).toBeTypeOf('function'));
    releaseRefresh();
    const [ok1, ok2] = await Promise.all([firstFlight, dupFlight]);
    expect([ok1, ok2]).toEqual([true, true]);
    expect(send.mock.calls).toEqual([
      ['/api/quota/magpie/refresh', 'POST', { sourceId: 'gw', provider: 'agy-tui', user: 'alice@example.com', directory: '/fixture' }],
    ]);
    expect(controller.state().usage.refreshingItems[magpieRefreshKey(aliceTarget)]).toBeUndefined();
    const agyCard = controller.state().quotaCards.find((card) => card.id === 'magpie:gw:agy-tui');
    expect(agyCard?.rows).toHaveLength(2);
    expect(agyCard?.rows[0].stale).toBe(false);
    expect(agyCard?.rows[0].windows[0][1].remainingPercent).toBe(82);
    expect(agyCard?.rows[1].windows[0][1].remainingPercent).toBe(70);
    expect(controller.state().quotaCards.some((card) => card.id === 'magpie:gw:codex')).toBe(true);

    const refreshed = agyCard!.result;
    const [alice, bob] = refreshed.usage!.accounts!;
    agyListResult = {
      ...refreshed,
      usage: { ...refreshed.usage!, accounts: [{ ...alice, manualRefresh: undefined, readAt: 300 }, bob] },
    };
    await controller.refreshQuota();
    const reloaded = controller.state().quotaCards.find((card) => card.id === refreshed.providerId)!.result;
    const [reloadedAlice, reloadedBob] = reloaded.usage!.accounts!;
    expect(reloadedAlice.readAt).toBe(300);
    expect(resolveMagpieRefreshTarget(reloaded, reloadedAlice)).toEqual(aliceTarget);
    expect(resolveMagpieRefreshTarget(reloaded, reloadedBob)).toBeNull();

    // Failed single-item refresh preserves existing card and account data.
    failNext = true;
    releaseRefresh = undefined as unknown as () => void;
    const failedFlight = controller.refreshMagpieItem(aliceTarget);
    await vi.waitFor(() => expect(releaseRefresh).toBeTypeOf('function'));
    releaseRefresh();
    expect(await failedFlight).toBe(false);
    expect(controller.state().quotaCards.find((card) => card.id === 'magpie:gw:agy-tui')?.rows[0].windows[0][1].remainingPercent).toBe(82);

    // Host lane replacement fences late single-item completions and clears refreshing state.
    failNext = false;
    releaseRefresh = undefined as unknown as () => void;
    const fencedFlight = controller.refreshMagpieItem(aliceTarget);
    await vi.waitFor(() => expect(releaseRefresh).toBeTypeOf('function'));
    controller.replaceLane(null);
    expect(controller.state().usage.refreshingItems).toEqual({});
    releaseRefresh();
    expect(await fencedFlight).toBe(false);
    controller.dispose();
  });

  it('resolves horizontal bar and heatmap scrub coordinates across gaps, edges, and week padding', () => {
    // 4 bars across 106pt with 2pt gaps -> each slot is 25pt wide, step is 27pt
    expect(resolveScrubSlotIndex(-20, 106, 4, 2)).toBe(0);
    expect(resolveScrubSlotIndex(0, 106, 4, 2)).toBe(0);
    expect(resolveScrubSlotIndex(25.5, 106, 4, 2)).toBe(0);
    expect(resolveScrubSlotIndex(26.5, 106, 4, 2)).toBe(1);
    expect(resolveScrubSlotIndex(53.5, 106, 4, 2)).toBe(2);
    expect(resolveScrubSlotIndex(106, 106, 4, 2)).toBe(3);
    expect(resolveScrubSlotIndex(150, 106, 4, 2)).toBe(3);
    expect(resolveScrubSlotIndex(10, 0, 4, 2)).toBeNull();
    expect(resolveScrubSlotIndex(10, 100, 0, 2)).toBeNull();

    // Heatmap cell resolution: 10pt cells + 2pt gaps -> 12pt step
    expect(resolveHeatmapGridCell(10.5, 22.5, 10, 2, 5, 7, false)).toEqual({ column: 0, row: 1 });
    expect(resolveHeatmapGridCell(11.5, 23.5, 10, 2, 5, 7, false)).toEqual({ column: 1, row: 2 });
    expect(resolveHeatmapGridCell(-10, 100, 10, 2, 5, 7, false)).toBeNull();
    expect(resolveHeatmapGridCell(-10, 100, 10, 2, 5, 7, true)).toEqual({ column: 0, row: 6 });
    expect(resolveHeatmapGridCell(999, -5, 10, 2, 5, 7, true)).toEqual({ column: 4, row: 0 });

    // Week padding fallback during scrubbing vs strict tap
    const weeks = [
      [null, null, '2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'],
      ['2026-01-06', '2026-01-07', null, null, null, null, null],
    ];
    expect(resolveHeatmapWeekDay(weeks, 0, 0, false)).toBeNull();
    expect(resolveHeatmapWeekDay(weeks, 0, 0, true)).toBe('2026-01-01');
    expect(resolveHeatmapWeekDay(weeks, 1, 6, false)).toBeNull();
    expect(resolveHeatmapWeekDay(weeks, 1, 6, true)).toBe('2026-01-07');
    expect(resolveHeatmapWeekDay(weeks, 0, 4, false)).toBe('2026-01-03');
  });

  it('keeps hero spend untruncated and wires drag-to-scrub on NSH spend bar and heatmap charts', () => {
    const source = readFileSync(path.join(root, 'usage-insights.tsx'), 'utf8');
    const heroSpendBlock = source.match(/testID="usage-insights-hero-spend"[\s\S]*?>/)?.[0] ?? '';
    expect(heroSpendBlock).toContain('flex: 1');
    expect(heroSpendBlock).toContain('minWidth: 0');
    expect(heroSpendBlock).not.toContain('numberOfLines: 1');
    expect(heroSpendBlock).toContain('letterSpacing: androidUsage ? 0 : -1.2');
    expect(source).toContain('testID="usage-insights-spend-plot"');
    expect(source).toContain('...pan.panHandlers');
    expect(source).toContain('...yearPan.panHandlers');
    expect(source).toContain('panActivation={visibleBuckets().length > 0 ? { activeOffsetX: 6, failOffsetY: 10 } : undefined}');
    expect(source).toContain('panActivation={{ activeOffsetX: 6, failOffsetY: 10 }}');
    expect(source).toContain('testID="usage-insights-pager"');
    expect(source).toContain('pagingEnabled');
    expect(source).toContain('scrollValue={pagerScrollX}');
    expect(source).toContain("testID={visible() ? 'usage-insights-tab-thumb' : undefined}");
  });

  it('maps horizontal pager offsets, segment targets, and blended header scroll collapse cleanly', () => {
    expect(resolveUsageSegmentFromOffset(0, 390)).toBe('overview');
    expect(resolveUsageSegmentFromOffset(-40, 390)).toBe('overview');
    expect(resolveUsageSegmentFromOffset(194.9, 390)).toBe('overview');
    expect(resolveUsageSegmentFromOffset(195, 390)).toBe('limits');
    expect(resolveUsageSegmentFromOffset(390, 390)).toBe('limits');
    expect(resolveUsageSegmentFromOffset(450, 390)).toBe('limits');
    expect(resolveUsageSegmentFromOffset(200, 0)).toBe('overview');
    expect(resolveUsageSegmentFromOffset(Number.NaN, 390)).toBe('overview');

    expect(usageSegmentOffsetX('overview', 390)).toBe(0);
    expect(usageSegmentOffsetX('limits', 390)).toBe(390);
    expect(usageSegmentOffsetX('limits', 0)).toBe(0);

    expect(interpolateUsageHeaderScrollY(120, 0, 0, 400)).toBe(120);
    expect(interpolateUsageHeaderScrollY(120, 0, 200, 400)).toBe(60);
    expect(interpolateUsageHeaderScrollY(120, 0, 400, 400)).toBe(0);
    expect(interpolateUsageHeaderScrollY(120, 0, -50, 400)).toBe(120);
    expect(interpolateUsageHeaderScrollY(120, 0, 500, 400)).toBe(0);
    expect(interpolateUsageHeaderScrollY(-20, 80, 200, 400)).toBe(40);
  });

  it('partitions desktop quota window tiles into balanced horizontal rows by width and count', () => {
    expect(resolveQuotaWindowColumns(0, 1080)).toBe(1);
    expect(resolveQuotaWindowColumns(1, 1080)).toBe(1);
    expect(resolveQuotaWindowColumns(2, 1080)).toBe(2);
    expect(resolveQuotaWindowColumns(2, 480)).toBe(1);
    expect(resolveQuotaWindowColumns(3, 1080)).toBe(3);
    expect(resolveQuotaWindowColumns(3, 640)).toBe(2);
    expect(resolveQuotaWindowColumns(4, 1080)).toBe(4);
    expect(resolveQuotaWindowColumns(4, 840)).toBe(2);
    expect(resolveQuotaWindowColumns(5, 1080)).toBe(3);
    expect(resolveQuotaWindowColumns(6, 1080)).toBe(3);
    expect(resolveQuotaWindowColumns(8, 1080)).toBe(4);

    expect(partitionQuotaWindowRows(['a', 'b', 'c', 'd'], 1020)).toEqual([['a', 'b', 'c', 'd']]);
    expect(partitionQuotaWindowRows(['a', 'b', 'c', 'd'], 780)).toEqual([['a', 'b'], ['c', 'd']]);
    expect(partitionQuotaWindowRows(['a', 'b', 'c', 'd', 'e'], 900)).toEqual([['a', 'b', 'c'], ['d', 'e']]);
    expect(partitionQuotaWindowRows([], 1020)).toEqual([]);
  });

  it('wires Magpie manual refresh in desktop Services Popover and Liquid Glass single-column Limits in desktop-usage', () => {
    const titlebar = readFileSync(path.join(root, 'desktop-titlebar.tsx'), 'utf8');
    expect(titlebar).toContain('write: (path, method, body) => lane.request(path, method, body)');
    expect(titlebar).toContain('refreshMagpieItem');
    expect(titlebar).toContain('desktop-services-quota-refresh-');
    expect(titlebar).toContain('onRefreshSection');
    expect(titlebar).toContain('formatTitlebarQuotaWindowLabel(row.label)');
    expect(titlebar).toContain('desktop-services-quota-item-error');

    const desktopUsage = readFileSync(path.join(root, 'desktop-usage.tsx'), 'utf8');
    expect(desktopUsage).toContain('desktopGlassToolbarCapsuleStyle(999)');
    expect(desktopUsage).toContain('desktopGlassCardStyle(radius)');
    expect(desktopUsage).toContain('partitionQuotaWindowRows');
    expect(desktopUsage).toContain('usageInsights.limits.footnoteMarker');
    expect(desktopUsage).toContain('handleRefreshMagpieItem');
    expect(desktopUsage).not.toContain('quotaCardRows');
  });

  it('uses shared semantic brand/fallback series colors across mobile and desktop NSH usage panels', () => {
    const mobile = readFileSync(path.join(root, 'usage-insights.tsx'), 'utf8');
    const desktop = readFileSync(path.join(root, 'desktop-usage.tsx'), 'utf8');

    expect(mobile).toContain('resolveUsageSeriesSwatch');
    expect(mobile).toContain('buildModelProviderIndex');
    expect(mobile).not.toContain('u().gradients[index % 5]');

    expect(desktop).toContain('resolveUsageSeriesSwatch');
    expect(desktop).toContain('buildModelProviderIndex');
    expect(desktop).not.toContain('seriesGradient(idx + 2)');
    expect(desktop).not.toContain('seriesGradient(idx)');
  });
});
