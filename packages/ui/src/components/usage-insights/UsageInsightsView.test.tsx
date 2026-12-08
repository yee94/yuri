import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAppLocation,
  buildSessionPath,
  buildUsagePath,
  parseAppPath,
} from '@/router/pathContract';
import {
  isExclusiveFullMainPrimary,
  resolvePrimarySurface,
} from '@/router/primarySurface';
import { serializeAppPath } from '@/lib/router/serializeRoute';
import { routeStateFromPath } from '@/lib/router/parseRoute';
import { TooltipProvider } from '@/components/ui/tooltip';
import { I18nProvider, useI18nStore } from '@/lib/i18n';
import { SidebarFooter } from '@/components/session/sidebar/SidebarFooter';
import { useUIStore } from '@/stores/useUIStore';
import { useQuotaStore } from '@/stores/useQuotaStore';
import type { UsageAnalyticsResponse } from '@/types/usageAnalytics';
import { UsageInsightsView } from './UsageInsightsView';

const mockRuntimeFetch = vi.hoisted(() => vi.fn());

vi.mock('@/lib/runtime-fetch', async () => {
  const actual = await vi.importActual<typeof import('@/lib/runtime-fetch')>('@/lib/runtime-fetch');
  return {
    ...actual,
    runtimeFetch: mockRuntimeFetch,
  };
});

vi.mock('@/components/session/sidebar/DeviceConnections', () => ({
  DeviceConnections: () => null,
}));

vi.mock('@/components/session/sidebar/SidebarBackgroundTasks', () => ({
  SidebarBackgroundTasks: () => null,
}));

function makeAnalyticsPayload(overrides: Partial<UsageAnalyticsResponse> = {}): UsageAnalyticsResponse {
  const now = Date.UTC(2026, 4, 10, 12, 0, 0);
  return {
    summary: {
      costUsd: 12.5,
      totalTokens: 1_850_000,
      inputTokens: 450_000,
      outputTokens: 150_000,
      reasoningTokens: 50_000,
      cacheReadTokens: 1_150_000,
      cacheWriteTokens: 50_000,
      cacheHitRate: 0.72,
      sessions: 14,
      turns: 86,
      errors: 1,
      avgTokensPerTurn: 21512,
      avgCostPerSession: 0.89,
      activeDays: 22,
      currentStreakDays: 5,
      longestStreakDays: 9,
    },
    previousPeriod: {
      costUsd: 10,
      totalTokens: 1_500_000,
      sessions: 12,
      turns: 70,
      costDeltaPct: 25,
      tokensDeltaPct: 23.3,
      sessionsDeltaPct: 16.7,
      turnsDeltaPct: 22.9,
    },
    buckets: [
      {
        ts: now - 86400_000,
        label: '5/9',
        totalCostUsd: 5.5,
        totalTokens: 800_000,
        inputTokens: 200_000,
        outputTokens: 60_000,
        reasoningTokens: 20_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 20_000,
        sessions: 6,
        turns: 40,
        breakdown: {
          claude: { costUsd: 4.0, tokens: 600_000, sessions: 4, turns: 28 },
          codex: { costUsd: 1.5, tokens: 200_000, sessions: 2, turns: 12 },
        },
      },
      {
        ts: now,
        label: '5/10',
        totalCostUsd: 7.0,
        totalTokens: 1_050_000,
        inputTokens: 250_000,
        outputTokens: 90_000,
        reasoningTokens: 30_000,
        cacheReadTokens: 650_000,
        cacheWriteTokens: 30_000,
        sessions: 8,
        turns: 46,
        breakdown: {
          claude: { costUsd: 5.0, tokens: 750_000, sessions: 5, turns: 32 },
          codex: { costUsd: 2.0, tokens: 300_000, sessions: 3, turns: 14 },
        },
      },
    ],
    series: [
      { key: 'claude', label: 'Claude' },
      { key: 'codex', label: 'Codex' },
    ],
    providers: [
      {
        id: 'claude',
        label: 'Claude',
        costUsd: 9.0,
        totalTokens: 1_350_000,
        inputTokens: 320_000,
        outputTokens: 110_000,
        reasoningTokens: 40_000,
        cacheReadTokens: 840_000,
        cacheWriteTokens: 40_000,
        sessions: 9,
        turns: 60,
        share: 0.72,
      },
      {
        id: 'codex',
        label: 'Codex',
        costUsd: 3.5,
        totalTokens: 500_000,
        inputTokens: 130_000,
        outputTokens: 40_000,
        reasoningTokens: 10_000,
        cacheReadTokens: 310_000,
        cacheWriteTokens: 10_000,
        sessions: 5,
        turns: 26,
        share: 0.28,
      },
    ],
    models: [
      {
        id: 'claude-sonnet-4.5',
        label: 'claude-sonnet-4.5',
        providerId: 'claude',
        providerLabel: 'Claude',
        costUsd: 9.0,
        totalTokens: 1_350_000,
        inputTokens: 320_000,
        outputTokens: 110_000,
        reasoningTokens: 40_000,
        cacheReadTokens: 840_000,
        cacheWriteTokens: 40_000,
        sessions: 9,
        turns: 60,
        share: 0.72,
      },
    ],
    projects: [
      {
        dir: '/workspace/yuri',
        label: 'yuri',
        costUsd: 12.5,
        totalTokens: 1_850_000,
        sessions: 14,
        turns: 86,
        share: 1,
      },
    ],
    heatmap: Array.from({ length: 14 }, (_, idx) => ({
      date: `2026-04-${String(idx + 1).padStart(2, '0')}`,
      ts: now - (13 - idx) * 86400_000,
      costUsd: idx % 2 === 0 ? 1.2 : 0,
      totalTokens: idx % 2 === 0 ? 120_000 : 0,
      turns: idx % 2 === 0 ? 8 : 0,
      sessions: idx % 2 === 0 ? 2 : 0,
      level: idx % 2 === 0 ? 2 : 0,
    })),
    availableFilters: {
      providers: [
        { id: 'claude', label: 'Claude' },
        { id: 'codex', label: 'Codex' },
      ],
      models: [
        { id: 'claude-sonnet-4.5', label: 'claude-sonnet-4.5', providerId: 'claude', providerLabel: 'Claude' },
      ],
      projects: [{ dir: '/workspace/yuri', label: 'yuri' }],
    },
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
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

describe('/usage route contract', () => {
  it('parses, serializes, and marks usage as an exclusive full-main primary', () => {
    expect(resolvePrimarySurface('usage', false)).toEqual({ primary: 'usage', sessionTool: null });
    expect(isExclusiveFullMainPrimary('usage')).toBe(true);

    expect(buildUsagePath()).toBe('/usage');
    expect(buildUsagePath({ usageView: 'limits' })).toBe('/usage/limits');
    expect(buildAppLocation({ tab: 'usage', usageView: 'limits' })).toBe('/usage/limits');
    expect(buildSessionPath({ sessionId: 'ses_1', tab: 'usage' })).toBe('/usage');

    expect(parseAppPath('/usage')).toEqual({ kind: 'usage', usageView: 'overview' });
    expect(parseAppPath('/usage/limits')).toEqual({ kind: 'usage', usageView: 'limits' });

    expect(routeStateFromPath('/usage/limits').tab).toBe('usage');
    expect(routeStateFromPath('/usage/limits').usageView).toBe('limits');

    expect(serializeAppPath({
      sessionId: 'ses_ignored',
      tab: 'usage',
      usageView: 'limits',
      isSettingsOpen: false,
      settingsPath: 'home',
      diffFile: null,
    })).toBe('/usage/limits');
  });
});

describe('UsageInsightsView & SidebarFooter entry', () => {
  const originalFetchAllQuotas = useQuotaStore.getState().fetchAllQuotas;
  const originalLoadSettings = useQuotaStore.getState().loadSettings;
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    mockRuntimeFetch.mockReset();
    mockRuntimeFetch.mockImplementation(async (url: string) => {
      if (String(url).startsWith('/api/usage/analytics')) {
        return new Response(JSON.stringify(makeAnalyticsPayload()), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    useUIStore.setState({
      activeMainTab: 'usage',
      usageInsightsView: 'overview',
      isSettingsDialogOpen: false,
      isSidebarOpen: true,
      isMobile: false,
    });
    useQuotaStore.setState({
      results: [
        {
          providerId: 'openai',
          providerName: 'OpenAI',
          ok: true,
          configured: true,
          fetchedAt: Date.now(),
          usage: {
            windows: {
              '5h': {
                usedPercent: 25,
                remainingPercent: 75,
                windowSeconds: 18000,
                resetAfterSeconds: 7200,
                resetAt: Date.now() + 7200_000,
                resetAtFormatted: null,
                resetAfterFormatted: '2h',
              },
            },
          },
        },
        {
          providerId: 'claude',
          providerName: 'Claude',
          ok: true,
          configured: true,
          fetchedAt: Date.now(),
          usage: {
            windows: {
              '5h': {
                usedPercent: 88,
                remainingPercent: 12,
                windowSeconds: 18000,
                resetAfterSeconds: 3600,
                resetAt: Date.now() + 3600_000,
                resetAtFormatted: null,
                resetAfterFormatted: '1h',
              },
            },
          },
        },
      ],
      isLoading: false,
      error: null,
      displayMode: 'remaining',
      providerOrder: [],
      readLowQuotaProviders: new Set(),
      fetchAllQuotas: vi.fn(async () => undefined),
      loadSettings: vi.fn(async () => undefined),
    });
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    container = null;
    root = null;
    useQuotaStore.setState({
      fetchAllQuotas: originalFetchAllQuotas,
      loadSettings: originalLoadSettings,
    });
  });

  it('clears both unread dots on viewing Limits and follows the saved provider order', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    useQuotaStore.setState({ providerOrder: ['openai', 'claude'] });
    const onOpenUsage = vi.fn();

    await act(async () => {
      root!.render(
        <I18nProvider>
          <QueryClientProvider client={queryClient}>
            <TooltipProvider>
              <UsageInsightsView />
              <SidebarFooter
                onOpenSettings={vi.fn()}
                onOpenUsage={onOpenUsage}
                usageActive={true}
                onOpenShortcuts={vi.fn()}
              />
            </TooltipProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(container!.textContent).toContain('claude-sonnet-4.5');
    expect(container!.textContent).toContain('yuri');

    const tabs = Array.from(container!.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    const [overviewTab, limitsTab] = tabs;
    const footerButton = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-footer-usage-button"]')!;
    const limitsDot = () => limitsTab.querySelector('.us-seg-dot');
    const footerDot = () => footerButton.querySelector('span[aria-hidden="true"]');
    expect(limitsDot()).toBeTruthy();
    expect(footerDot()).toBeTruthy();

    await act(async () => {
      limitsTab.click();
    });
    expect(limitsDot()).toBeNull();
    expect(footerDot()).toBeNull();
    expect(container!.querySelector('.us-summary-chip.is-warn')).toBeTruthy();

    const headings = () => Array.from(container!.querySelectorAll('.us-quota-card h3'), (h) => h.textContent);
    expect(headings()).toEqual(['OpenAI', 'Claude']);
    await act(async () => useQuotaStore.setState({ providerOrder: ['claude', 'openai'] }));
    expect(headings()).toEqual(['Claude', 'OpenAI']);

    await act(async () => overviewTab.click());
    await act(async () => {
      useQuotaStore.setState(({ results }) => ({
        results: results.map((result) => ({ ...result, fetchedAt: result.fetchedAt + 1000 })),
      }));
    });
    expect(limitsDot()).toBeNull();
    expect(footerDot()).toBeNull();

    await act(async () => {
      useQuotaStore.setState(({ results }) => ({
        results: results.map((result) => result.providerId === 'openai'
          ? { ...result, usage: results[1].usage }
          : result),
      }));
    });
    expect(limitsDot()).toBeTruthy();
    expect(footerDot()).toBeTruthy();

    // SidebarFooter usage button triggers callback and marks active state
    expect(footerButton.getAttribute('aria-current')).toBe('page');
    await act(async () => footerButton.click());
    expect(onOpenUsage).toHaveBeenCalledTimes(1);
  });

  it('defaults spending to the current language and resets manual currency on language changes', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { setLocale, locale: originalLocale } = useI18nStore.getState();

    try {
      await act(async () => {
        setLocale('zh-CN', false);
        root!.render(
          <I18nProvider>
            <QueryClientProvider client={queryClient}>
              <UsageInsightsView />
            </QueryClientProvider>
          </I18nProvider>,
        );
      });
      await flushMicrotasks();

      const currencyButton = () => Array.from(container!.querySelectorAll('button')).find(
        (button) => /^(CNY ¥|USD \$)$/.test(button.textContent ?? ''),
      );
      const modelRow = () => Array.from(container!.querySelectorAll('button')).find(
        (button) => button.textContent?.includes('claude-sonnet-4.5'),
      );

      expect(currencyButton()?.textContent).toBe('CNY ¥');
      expect(modelRow()?.textContent).toContain('¥65.25');

      await act(async () => currencyButton()!.click());
      expect(currencyButton()?.textContent).toBe('USD $');
      expect(modelRow()?.textContent).toContain('$9.00');

      await act(async () => setLocale('zh-TW', false));
      expect(currencyButton()?.textContent).toBe('CNY ¥');

      await act(async () => setLocale('en', false));
      expect(currencyButton()?.textContent).toBe('USD $');

      await act(async () => setLocale('zh-CN', false));
      expect(currencyButton()?.textContent).toBe('CNY ¥');
    } finally {
      await act(async () => setLocale(originalLocale, false));
    }
  });

  it('shows each account’s quota windows under its own identity and keeps partial results visible', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const firstWindow = {
      label: 'Other Models',
      usedPercent: 88,
      remainingPercent: 12,
      windowSeconds: null,
      resetAfterSeconds: null,
      resetAt: null,
      resetAtFormatted: null,
      resetAfterFormatted: null,
    };
    const secondWindow = { ...firstWindow, usedPercent: 25, remainingPercent: 75 };
    const account = { name: 'Cursor', plan: 'Pro', kind: '', from: '', balance: '', readAt: null, stale: false };
    useUIStore.setState({ usageInsightsView: 'limits' });
    useQuotaStore.setState({ results: [{
      providerId: 'magpie:test:cursor',
      providerName: 'Cursor · Magpie',
      configured: true,
      ok: false,
      fetchedAt: 0,
      usage: {
        windows: { flattened: { ...firstWindow, label: 'Flattened window' } },
        accounts: [
          { ...account, id: 'first', user: 'account-a', windows: { '0:Other Models': firstWindow } },
          { ...account, id: 'second', user: 'account-b', windows: { '0:Other Models': secondWindow } },
          { ...account, id: 'third', user: 'account-c', windows: {}, error: 'Unavailable' },
        ],
      },
    }] });

    await act(async () => {
      root!.render(
        <I18nProvider>
          <QueryClientProvider client={queryClient}>
            <UsageInsightsView />
          </QueryClientProvider>
        </I18nProvider>,
      );
    });

    const first = container!.querySelector('section[aria-label="Cursor · account-a"]');
    const second = container!.querySelector('section[aria-label="Cursor · account-b"]');
    const third = container!.querySelector('section[aria-label="Cursor · account-c"]');
    const meter = '[role="progressbar"][aria-label="Other Models"]';
    expect(first?.querySelector(meter)?.getAttribute('aria-valuenow')).toBe('12');
    expect(second?.querySelector(meter)?.getAttribute('aria-valuenow')).toBe('75');
    expect(third?.querySelector('.us-qc-error')?.textContent).toBeTruthy();
    expect(third?.querySelector(meter)).toBeNull();
    expect(container!.textContent).not.toContain('Flattened window');
  });

  it('exposes per-account refresh buttons for multi-account Magpie cards and triggers only that account refresh', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refreshMagpieItem = vi.fn(async () => true);
    const baseWindow = {
      label: '5h',
      usedPercent: 40,
      remainingPercent: 60,
      windowSeconds: null,
      resetAfterSeconds: null,
      resetAt: null,
      resetAtFormatted: null,
      resetAfterFormatted: null,
    };
    const account = { plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: null, stale: false };
    useUIStore.setState({ usageInsightsView: 'limits' });
    useQuotaStore.setState({
      refreshMagpieItem,
      results: [{
        providerId: 'magpie:gw:agy-tui',
        providerName: 'Antigravity (agy TUI) · Magpie',
        source: 'magpie',
        sourceId: 'gw',
        upstreamProviderId: 'agy-tui',
        configured: true,
        ok: true,
        fetchedAt: 100,
        usage: {
          windows: {},
          accounts: [
            { ...account, id: 'a1', name: 'Alice', user: 'alice@example.com', manualRefresh: true, windows: { '0:5h': baseWindow } },
            { ...account, id: 'a2', name: 'Bob', user: 'bob@example.com', manualRefresh: true, windows: { '0:5h': baseWindow } },
          ],
        },
      }, {
        providerId: 'magpie:gw:cursor',
        providerName: 'Cursor · Magpie',
        source: 'magpie',
        sourceId: 'gw',
        upstreamProviderId: 'cursor',
        configured: true,
        ok: true,
        fetchedAt: 100,
        usage: {
          windows: {},
          accounts: [
            { ...account, id: 'c1', name: 'AutoUser', user: 'auto@example.com', windows: { '0:5h': baseWindow } },
          ],
        },
      }],
    });

    await act(async () => {
      root!.render(
        <I18nProvider>
          <QueryClientProvider client={queryClient}>
            <UsageInsightsView />
          </QueryClientProvider>
        </I18nProvider>,
      );
    });

    const aliceBtn = container!.querySelector('button[aria-label="Refresh Alice"]') as HTMLButtonElement | null;
    const bobBtn = container!.querySelector('button[aria-label="Refresh Bob"]') as HTMLButtonElement | null;
    expect(aliceBtn).not.toBeNull();
    expect(bobBtn).not.toBeNull();
    expect(container!.querySelector('button[aria-label="Refresh Antigravity (agy TUI) · Magpie"]')).toBeNull();
    expect(container!.querySelector('button[aria-label="Refresh Cursor · Magpie"]')).toBeNull();
    expect(container!.querySelector('button[aria-label="Refresh AutoUser"]')).toBeNull();

    await act(async () => {
      aliceBtn!.click();
    });
    expect(refreshMagpieItem).toHaveBeenCalledTimes(1);
    expect(refreshMagpieItem).toHaveBeenCalledWith({
      sourceId: 'gw',
      provider: 'agy-tui',
      user: 'alice@example.com',
    });
  });

  it('assigns fixed representative brand colors and keeps chart series and bottom leaderboards consistent', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const now = Date.UTC(2026, 4, 10, 12, 0, 0);
    const payload = makeAnalyticsPayload({
      buckets: [
        {
          ts: now,
          label: '5/10',
          totalCostUsd: 12,
          totalTokens: 1_200_000,
          inputTokens: 400_000,
          outputTokens: 100_000,
          reasoningTokens: 0,
          cacheReadTokens: 700_000,
          cacheWriteTokens: 0,
          sessions: 6,
          turns: 30,
          breakdown: {
            codex: { costUsd: 6, tokens: 600_000, sessions: 3, turns: 15 },
            gemini: { costUsd: 4, tokens: 400_000, sessions: 2, turns: 10 },
            claude: { costUsd: 2, tokens: 200_000, sessions: 1, turns: 5 },
          },
        },
      ],
      series: [
        { key: 'codex', label: 'Codex' },
        { key: 'gemini', label: 'Gemini' },
        { key: 'claude', label: 'Claude' },
      ],
      models: [
        {
          id: 'gemini-2.5-pro',
          label: 'gemini-2.5-pro',
          providerId: 'gemini',
          providerLabel: 'Gemini',
          costUsd: 4,
          totalTokens: 400_000,
          inputTokens: 100_000,
          outputTokens: 50_000,
          reasoningTokens: 0,
          cacheReadTokens: 250_000,
          cacheWriteTokens: 0,
          sessions: 2,
          turns: 10,
          share: 0.33,
        },
        {
          id: 'gpt-5.4-codex',
          label: 'gpt-5.4-codex',
          providerId: 'codex',
          providerLabel: 'Codex',
          costUsd: 6,
          totalTokens: 600_000,
          inputTokens: 200_000,
          outputTokens: 50_000,
          reasoningTokens: 0,
          cacheReadTokens: 350_000,
          cacheWriteTokens: 0,
          sessions: 3,
          turns: 15,
          share: 0.5,
        },
        {
          id: 'claude-opus-4.6',
          label: 'claude-opus-4.6',
          providerId: 'claude',
          providerLabel: 'Claude',
          costUsd: 2,
          totalTokens: 200_000,
          inputTokens: 100_000,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 100_000,
          cacheWriteTokens: 0,
          sessions: 1,
          turns: 5,
          share: 0.17,
        },
      ],
    });

    mockRuntimeFetch.mockImplementation(async (url: string) => {
      if (String(url).startsWith('/api/usage/analytics')) {
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    await act(async () => {
      root!.render(
        <I18nProvider>
          <QueryClientProvider client={queryClient}>
            <UsageInsightsView />
          </QueryClientProvider>
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const legendColorByLabel = new Map<string, string>();
    for (const item of Array.from(container!.querySelectorAll('.us-lg-item'))) {
      const label = item.querySelector('span')?.textContent?.trim();
      const dot = item.querySelector('i') as HTMLElement | null;
      const bg = dot?.style.background || dot?.getAttribute('style') || '';
      if (label && bg) legendColorByLabel.set(label, bg);
    }

    expect(legendColorByLabel.get('Codex')).toContain('--us-brand-codex');
    expect(legendColorByLabel.get('Gemini')).toContain('--us-brand-gemini');
    expect(legendColorByLabel.get('Claude')).toContain('--us-brand-claude');

    const modelBarColorByLabel = new Map<string, string>();
    for (const row of Array.from(container!.querySelectorAll('.us-rank-row'))) {
      const label = row.querySelector('.us-rank-name strong')?.textContent?.trim();
      const bar = row.querySelector('.us-share-track u') as HTMLElement | null;
      const bg = bar?.style.background || bar?.getAttribute('style') || '';
      if (label && bg) modelBarColorByLabel.set(label, bg);
    }

    // Even when models appear in a different order than providers above, each model uses its brand color
    expect(modelBarColorByLabel.get('gemini-2.5-pro')).toContain('--us-brand-gemini');
    expect(modelBarColorByLabel.get('gpt-5.4-codex')).toContain('--us-brand-codex');
    expect(modelBarColorByLabel.get('claude-opus-4.6')).toContain('--us-brand-claude');
  });
});
