import React from 'react';
import { useEvent } from '@reactuses/core';
import { useQueryClient } from '@tanstack/react-query';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { useQuotaAutoRefresh, useQuotaStore } from '@/stores/useQuotaStore';
import { useUIStore, type UsageInsightsView as UsageTab } from '@/stores/useUIStore';
import {
  fetchUsageAnalytics,
  useUsageAnalyticsQuery,
} from '@/queries/usageAnalyticsQueries';
import { queryKeys } from '@/lib/queryRuntime';
import type {
  UsageAnalyticsCurrency,
  UsageAnalyticsGroupBy,
  UsageAnalyticsRange,
} from '@/types/usageAnalytics';
import { UsageOverviewPanel } from './UsageOverviewPanel';
import { UsageLimitsPanel } from './UsageLimitsPanel';
import { UsageSegment } from './UsageMotion';
import './usage-insights.css';

const REFRESH_TOAST_MS = 2800;

function selectLowQuotaCount(state: ReturnType<typeof useQuotaStore.getState>): number {
  let count = 0;
  for (const result of state.results) {
    if (!result.configured || !result.ok || !result.usage) continue;
    let isLow = false;
    for (const win of Object.values(result.usage.windows ?? {})) {
      if (typeof win?.remainingPercent === 'number' && win.remainingPercent <= 20) {
        isLow = true;
        break;
      }
    }
    if (!isLow && result.usage.accounts) {
      for (const acc of result.usage.accounts) {
        for (const win of Object.values(acc.windows ?? {})) {
          if (typeof win?.remainingPercent === 'number' && win.remainingPercent <= 20) {
            isLow = true;
            break;
          }
        }
        if (isLow) break;
      }
    }
    if (isLow) count += 1;
  }
  return count;
}

export const UsageInsightsView: React.FC = () => {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();

  const isSidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const isMobile = useUIStore((state) => state.isMobile);
  const activeTab = useUIStore((state) => state.usageInsightsView);
  const setActiveTab = useUIStore((state) => state.setUsageInsightsView);

  const loadQuotaSettings = useQuotaStore((state) => state.loadSettings);
  const fetchAllQuotas = useQuotaStore((state) => state.fetchAllQuotas);
  const quotaLoading = useQuotaStore((state) => state.isLoading);
  const lowQuotaCount = useQuotaStore(selectLowQuotaCount);

  useQuotaAutoRefresh();

  const [range, setRange] = React.useState<UsageAnalyticsRange>('7d');
  const [groupBy, setGroupBy] = React.useState<UsageAnalyticsGroupBy>('provider');
  const [provider, setProvider] = React.useState<string | null>(null);
  const [model, setModel] = React.useState<string | null>(null);
  const [project, setProject] = React.useState<string | null>(null);
  const [currencyOverride, setCurrencyOverride] = React.useState<{
    locale: typeof locale;
    currency: UsageAnalyticsCurrency;
  } | null>(null);
  const [isManualRefreshing, setIsManualRefreshing] = React.useState(false);
  const [refreshNonce, setRefreshNonce] = React.useState(0);
  const [toastVisible, setToastVisible] = React.useState(false);

  const defaultCurrency = locale === 'zh-CN' || locale === 'zh-TW' ? 'CNY' : 'USD';
  const currency = currencyOverride?.locale === locale ? currencyOverride.currency : defaultCurrency;
  if (currencyOverride && currencyOverride.locale !== locale) {
    setCurrencyOverride(null);
  }

  const queryParams = React.useMemo(
    () => ({ range, groupBy, provider, model, project }),
    [range, groupBy, provider, model, project],
  );

  const analyticsQuery = useUsageAnalyticsQuery(queryParams, true);

  // Entrance choreography replays once fresh data for a new filter set has settled
  // (placeholder data from the previous filter set does not replay it).
  const paramsKey = `${range}|${groupBy}|${provider ?? ''}|${model ?? ''}|${project ?? ''}`;
  const settledParamsKey = analyticsQuery.data && !analyticsQuery.isPlaceholderData ? paramsKey : null;
  const [choreographyKey, setChoreographyKey] = React.useState<string | null>(null);
  if (settledParamsKey && settledParamsKey !== choreographyKey) {
    setChoreographyKey(settledParamsKey);
  }

  React.useEffect(() => {
    void loadQuotaSettings();
    void fetchAllQuotas();
  }, [loadQuotaSettings, fetchAllQuotas]);

  React.useEffect(() => {
    if (!toastVisible) return;
    const timer = window.setTimeout(() => setToastVisible(false), REFRESH_TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toastVisible, refreshNonce]);

  const handleResetFilters = useEvent(() => {
    setProvider(null);
    setModel(null);
    setProject(null);
  });

  const handleRefresh = useEvent(async () => {
    if (isManualRefreshing) return;
    setIsManualRefreshing(true);
    setToastVisible(false);
    try {
      const [analytics] = await Promise.allSettled([
        fetchUsageAnalytics(queryParams, { refresh: true }).then((fresh) => {
          queryClient.setQueryData(
            queryKeys.usageAnalytics.query({
              range: queryParams.range,
              groupBy: queryParams.groupBy,
              provider: queryParams.provider,
              model: queryParams.model,
              project: queryParams.project,
            }),
            fresh,
          );
        }),
        fetchAllQuotas(),
      ]);
      if (analytics.status === 'fulfilled') {
        setRefreshNonce((n) => n + 1);
        setToastVisible(true);
      }
    } finally {
      setIsManualRefreshing(false);
    }
  });

  const handleOpenUsageSettings = useEvent(() => {
    const ui = useUIStore.getState();
    ui.setSettingsPage('usage');
    ui.setSettingsDialogOpen(true);
  });

  const handleKeyDown = useEvent((event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (
      target
      && (target.tagName === 'INPUT'
        || target.tagName === 'TEXTAREA'
        || target.tagName === 'SELECT'
        || target.isContentEditable)
    ) {
      return;
    }

    const key = event.key.toLowerCase();
    if (key === '1') setRange('24h');
    else if (key === '2') setRange('7d');
    else if (key === '3') setRange('30d');
    else if (key === '4') setRange('90d');
    else if (key === 'u') setActiveTab('overview');
    else if (key === 'l') setActiveTab('limits');
    else if (key === 'r') void handleRefresh();
  });

  React.useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [handleKeyDown]);

  const segmentOptions = [
    { value: 'overview' as const, label: t('usageInsights.tabs.overview') },
    { value: 'limits' as const, label: t('usageInsights.tabs.limits'), dot: lowQuotaCount > 0 },
  ] as const;

  const refreshing = isManualRefreshing || analyticsQuery.isFetching || quotaLoading;

  const refreshButton = isMobile ? (
    <button
      type="button"
      className="us-ios-circle"
      onClick={() => void handleRefresh()}
      aria-label={t('usageInsights.actions.refresh')}
      title={t('usageInsights.actions.refresh')}
    >
      <Icon name="refresh" className={`size-4${refreshing ? ' us-spin' : ''}`} />
    </button>
  ) : (
    <button
      type="button"
      className="us-icon-btn"
      onClick={() => void handleRefresh()}
      aria-label={t('usageInsights.actions.refresh')}
      title={t('usageInsights.actions.refresh')}
    >
      <Icon name="refresh" className={`size-[15px]${refreshing ? ' us-spin' : ''}`} />
    </button>
  );

  const stageKey = activeTab === 'limits'
    ? `limits:${refreshNonce}`
    : `overview:${choreographyKey ?? 'pending'}:${refreshNonce}`;

  return (
    <div className={`yuri-usage${isMobile ? ' is-ios' : ' is-mac'}`}>
      {isMobile ? (
        <header className="us-ios-header">
          <div className="us-ios-bar">
            <button
              type="button"
              className="us-ios-circle"
              onClick={() => useUIStore.getState().setActiveMainTab('chat')}
              aria-label={t('usageInsights.actions.back')}
              title={t('usageInsights.actions.back')}
            >
              <Icon name="arrow-left-s" className="size-5" />
            </button>
            <h1>{t('usageInsights.title')}</h1>
            <div className="us-ios-actions">
              {refreshButton}
              <button
                type="button"
                className="us-ios-circle"
                onClick={handleOpenUsageSettings}
                aria-label={t('usageInsights.actions.settings')}
                title={t('usageInsights.actions.settings')}
              >
                <Icon name="settings-3" className="size-4" />
              </button>
            </div>
          </div>
          <UsageSegment<UsageTab>
            options={segmentOptions}
            value={activeTab}
            onChange={setActiveTab}
            variant="ios"
            ariaLabel={t('usageInsights.tabs.ariaLabel')}
          />
        </header>
      ) : (
        <header
          className="us-mac-header app-region-drag"
          style={!isSidebarOpen ? { paddingLeft: 'calc(var(--yuri-titlebar-controls-width, 0px) + 26px)' } : undefined}
        >
          <div className="us-mac-title app-region-no-drag">
            <h1>{activeTab === 'limits' ? t('usageInsights.tabs.limits') : t('usageInsights.tabs.overview')}</h1>
          </div>
          <div className="us-mac-actions app-region-no-drag">
            <UsageSegment<UsageTab>
              options={segmentOptions}
              value={activeTab}
              onChange={setActiveTab}
              variant="mac"
              ariaLabel={t('usageInsights.tabs.ariaLabel')}
            />
            {refreshButton}
            <button
              type="button"
              className="us-icon-btn"
              onClick={handleOpenUsageSettings}
              aria-label={t('usageInsights.actions.settings')}
              title={t('usageInsights.actions.settings')}
            >
              <Icon name="settings-3" className="size-[15px]" />
            </button>
          </div>
        </header>
      )}

      {toastVisible ? (
        <div className="us-toast" role="status">
          <Icon name="check" className="size-[13px]" />
          <span>{t('usageInsights.status.refreshed')}</span>
        </div>
      ) : null}

      <div key={activeTab} className="us-scroll-body">
        {activeTab === 'overview' ? (
          <UsageOverviewPanel
            key={stageKey}
            data={analyticsQuery.data}
            isLoading={analyticsQuery.isLoading}
            error={analyticsQuery.error instanceof Error ? analyticsQuery.error : null}
            isIos={isMobile}
            range={range}
            onRangeChange={setRange}
            groupBy={groupBy}
            onGroupByChange={setGroupBy}
            provider={provider}
            onProviderChange={setProvider}
            model={model}
            onModelChange={setModel}
            project={project}
            onProjectChange={setProject}
            currency={currency}
            onCurrencyChange={(next) => setCurrencyOverride({ locale, currency: next })}
            onResetFilters={handleResetFilters}
            onRetry={() => void handleRefresh()}
          />
        ) : (
          <UsageLimitsPanel key={stageKey} onOpenUsageSettings={handleOpenUsageSettings} />
        )}
      </div>
    </div>
  );
};
