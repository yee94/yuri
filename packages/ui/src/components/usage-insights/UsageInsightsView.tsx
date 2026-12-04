import React from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { useEvent } from '@reactuses/core';
import { useQueryClient } from '@tanstack/react-query';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { formatTimeForPreference } from '@/lib/timeFormat';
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
import { CARD_EASE } from './UsageFormatters';
import { UsageSegmentedControl } from './UsageMotion';
import './usage-insights.css';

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
  const { t } = useI18n();
  const prefersReduced = useReducedMotion();
  const queryClient = useQueryClient();

  const isSidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const isMobile = useUIStore((state) => state.isMobile);
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);
  const activeTab = useUIStore((state) => state.usageInsightsView);
  const setActiveTab = useUIStore((state) => state.setUsageInsightsView);

  const loadQuotaSettings = useQuotaStore((state) => state.loadSettings);
  const fetchAllQuotas = useQuotaStore((state) => state.fetchAllQuotas);
  const quotaLoading = useQuotaStore((state) => state.isLoading);
  const quotaLastUpdated = useQuotaStore((state) => state.lastUpdated);
  const lowQuotaCount = useQuotaStore(selectLowQuotaCount);

  useQuotaAutoRefresh();

  const [range, setRange] = React.useState<UsageAnalyticsRange>('7d');
  const [groupBy, setGroupBy] = React.useState<UsageAnalyticsGroupBy>('provider');
  const [provider, setProvider] = React.useState<string | null>(null);
  const [model, setModel] = React.useState<string | null>(null);
  const [project, setProject] = React.useState<string | null>(null);
  const [currency, setCurrency] = React.useState<UsageAnalyticsCurrency>('USD');
  const [isManualRefreshing, setIsManualRefreshing] = React.useState(false);

  const queryParams = React.useMemo(
    () => ({ range, groupBy, provider, model, project }),
    [range, groupBy, provider, model, project],
  );

  const analyticsQuery = useUsageAnalyticsQuery(queryParams, true);

  React.useEffect(() => {
    void loadQuotaSettings();
    void fetchAllQuotas();
  }, [loadQuotaSettings, fetchAllQuotas]);

  const handleResetFilters = useEvent(() => {
    setProvider(null);
    setModel(null);
    setProject(null);
  });

  const handleRefresh = useEvent(async () => {
    if (isManualRefreshing) return;
    setIsManualRefreshing(true);
    try {
      await Promise.allSettled([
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

  const tabOptions = React.useMemo(
    () => [
      { value: 'overview' as const, label: t('usageInsights.tabs.overview') },
      {
        value: 'limits' as const,
        label: t('usageInsights.tabs.limits'),
        badge: lowQuotaCount > 0 ? lowQuotaCount : null,
      },
    ],
    [t, lowQuotaCount],
  );

  const refreshing = isManualRefreshing || analyticsQuery.isFetching || quotaLoading;
  const lastUpdatedTs = activeTab === 'limits'
    ? quotaLastUpdated
    : (analyticsQuery.data?.meta.lastSyncedAt ?? analyticsQuery.data?.meta.generatedAt ?? null);
  const lastUpdatedText = lastUpdatedTs
    ? formatTimeForPreference(lastUpdatedTs, timeFormatPreference, { fallback: '' })
    : '';

  return (
    <div className="yuri-usage-canvas flex h-full w-full flex-col overflow-hidden bg-[var(--surface-background)]">
      <div className="yuri-usage-aura" aria-hidden="true" />

      {/* macOS-native sticky titlebar */}
      <header
        className="app-region-drag flex shrink-0 items-center justify-between gap-3 border-b border-[var(--interactive-border)]/65 bg-[var(--surface-background)]/85 px-5 backdrop-blur-md"
        style={{
          minHeight: 'var(--yuri-header-height, 48px)',
          paddingLeft: !isMobile && !isSidebarOpen
            ? 'calc(var(--yuri-titlebar-controls-width, 0px) + 16px)'
            : undefined,
        }}
      >
        <div className="app-region-no-drag flex min-w-0 items-center gap-2.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-[var(--interactive-border)]/70 bg-[var(--surface-elevated)] text-[var(--primary-base)]">
            <Icon name="bar-chart-2" className="size-4" />
          </div>
          <div className="min-w-0">
            <h1 className="truncate text-[14px] font-semibold tracking-tight text-[var(--surface-foreground)]">
              {t('usageInsights.title')}
            </h1>
          </div>
        </div>

        <div className="app-region-no-drag flex items-center justify-center">
          <UsageSegmentedControl<UsageTab>
            options={tabOptions}
            value={activeTab}
            onChange={setActiveTab}
            layoutId="usage-primary-segment-pill"
            ariaLabel={t('usageInsights.tabs.ariaLabel')}
          />
        </div>

        <div className="app-region-no-drag flex items-center gap-1.5">
          {lastUpdatedText ? (
            <span className="hidden text-[11px] tabular-nums text-[var(--surface-mutedForeground)] xl:inline">
              {t('usageInsights.status.updatedAt', { time: lastUpdatedText })}
            </span>
          ) : null}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 rounded-lg text-[var(--surface-mutedForeground)] hover:bg-[var(--interactive-hover)] hover:text-[var(--surface-foreground)]"
                onClick={() => void handleRefresh()}
                aria-label={t('usageInsights.actions.refresh')}
              >
                <Icon
                  name="refresh"
                  className={cn('size-4', refreshing ? 'motion-safe:animate-spin' : '')}
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('usageInsights.actions.refresh')}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 rounded-lg text-[var(--surface-mutedForeground)] hover:bg-[var(--interactive-hover)] hover:text-[var(--surface-foreground)]"
                onClick={handleOpenUsageSettings}
                aria-label={t('usageInsights.actions.settings')}
              >
                <Icon name="settings-3" className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('usageInsights.actions.settings')}</TooltipContent>
          </Tooltip>
        </div>
      </header>

      {/* Main Scroll Canvas */}
      <div className="flex-1 overflow-y-auto px-5 py-5 md:px-7">
        <div className="mx-auto w-full max-w-[1160px] pb-8">
          {activeTab === 'overview' ? (
            <motion.div
              key="overview"
              initial={prefersReduced ? { opacity: 1 } : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={prefersReduced ? { duration: 0.01 } : { duration: 0.24, ease: CARD_EASE }}
            >
              <UsageOverviewPanel
                data={analyticsQuery.data}
                isLoading={analyticsQuery.isLoading}
                isFetching={analyticsQuery.isFetching}
                error={analyticsQuery.error instanceof Error ? analyticsQuery.error : null}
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
                onCurrencyChange={setCurrency}
                onResetFilters={handleResetFilters}
                onRetry={() => void handleRefresh()}
              />
            </motion.div>
          ) : (
            <motion.div
              key="limits"
              initial={prefersReduced ? { opacity: 1 } : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={prefersReduced ? { duration: 0.01 } : { duration: 0.24, ease: CARD_EASE }}
            >
              <UsageLimitsPanel onOpenUsageSettings={handleOpenUsageSettings} />
            </motion.div>
          )}
        </div>
      </div>
    </div>
  );
};
