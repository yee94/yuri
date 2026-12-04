import React from 'react';
import { useEvent } from '@reactuses/core';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type {
  UsageAnalyticsCurrency,
  UsageAnalyticsGroupBy,
  UsageAnalyticsHeatmapCell,
  UsageAnalyticsRange,
  UsageAnalyticsResponse,
} from '@/types/usageAnalytics';
import {
  formatCompactNumber,
  formatCurrencyAmount,
  formatDeltaPercent,
  formatPercentShare,
  getHeatmapCellColor,
} from './UsageFormatters';
import {
  AnimatedBarPlot,
  AnimatedNumber,
  StaggerCard,
  UsageSegmentedControl,
} from './UsageMotion';

interface UsageOverviewPanelProps {
  data: UsageAnalyticsResponse | undefined;
  isLoading: boolean;
  isFetching: boolean;
  error: Error | null;
  range: UsageAnalyticsRange;
  onRangeChange: (next: UsageAnalyticsRange) => void;
  groupBy: UsageAnalyticsGroupBy;
  onGroupByChange: (next: UsageAnalyticsGroupBy) => void;
  provider: string | null;
  onProviderChange: (next: string | null) => void;
  model: string | null;
  onModelChange: (next: string | null) => void;
  project: string | null;
  onProjectChange: (next: string | null) => void;
  currency: UsageAnalyticsCurrency;
  onCurrencyChange: (next: UsageAnalyticsCurrency) => void;
  onResetFilters: () => void;
  onRetry: () => void;
}

function DeltaPill({
  delta,
  ariaLabel,
}: {
  delta: number | null | undefined;
  ariaLabel: string;
}): React.ReactElement | null {
  const formatted = formatDeltaPercent(delta);
  if (!formatted) return null;
  const isUp = (delta ?? 0) > 0;
  const isDown = (delta ?? 0) < 0;

  return (
    <span
      aria-label={ariaLabel}
      className={cn(
        'inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums',
        isUp
          ? 'bg-[var(--status-warning)]/14 text-[var(--status-warning)]'
          : isDown
            ? 'bg-[var(--status-success)]/14 text-[var(--status-success)]'
            : 'bg-[var(--surface-muted)] text-[var(--surface-mutedForeground)]',
      )}
    >
      {isUp ? <Icon name="arrow-up" className="size-3" /> : isDown ? <Icon name="arrow-down" className="size-3" /> : null}
      <span>{formatted}</span>
    </span>
  );
}

function ActivityHeatmapCard({
  cells,
  activeDays,
  currentStreakDays,
  longestStreakDays,
  backfilling,
  currency,
}: {
  cells: UsageAnalyticsHeatmapCell[];
  activeDays: number;
  currentStreakDays: number;
  longestStreakDays: number;
  backfilling: boolean;
  currency: UsageAnalyticsCurrency;
}): React.ReactElement {
  const { t } = useI18n();
  const [hovered, setHovered] = React.useState<UsageAnalyticsHeatmapCell | null>(null);

  const weeks = React.useMemo(() => {
    const result: UsageAnalyticsHeatmapCell[][] = [];
    for (let i = 0; i < cells.length; i += 7) {
      result.push(cells.slice(i, i + 7));
    }
    return result;
  }, [cells]);

  return (
    <StaggerCard index={4} className="p-5">
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[14px] font-semibold tracking-tight text-[var(--surface-foreground)]">
            {t('usageInsights.heatmap.title')}
          </h3>
          <p className="mt-0.5 text-xs text-[var(--surface-mutedForeground)]">
            {t('usageInsights.heatmap.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums">
          {backfilling ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--primary-base)]/30 bg-[var(--primary-base)]/10 px-2.5 py-0.5 text-[11px] font-medium text-[var(--primary-base)]">
              <Icon name="refresh" className="size-3 motion-safe:animate-spin" />
              <span>{t('usageInsights.status.backfilling')}</span>
            </span>
          ) : null}
          <span className="text-[var(--surface-mutedForeground)]">
            {t('usageInsights.heatmap.activeDays')}{' '}
            <strong className="font-semibold text-[var(--surface-foreground)]">{activeDays}</strong>
          </span>
          <span className="text-[var(--surface-mutedForeground)]">
            {t('usageInsights.heatmap.currentStreak')}{' '}
            <strong className="font-semibold text-[var(--surface-foreground)]">
              {currentStreakDays}d
            </strong>
          </span>
          <span className="text-[var(--surface-mutedForeground)]">
            {t('usageInsights.heatmap.longestStreak')}{' '}
            <strong className="font-semibold text-[var(--surface-foreground)]">
              {longestStreakDays}d
            </strong>
          </span>
        </div>
      </div>

      <div className="overflow-x-auto pb-1">
        <div
          className="inline-grid min-w-full grid-flow-col gap-[3px]"
          style={{ gridTemplateColumns: `repeat(${Math.max(1, weeks.length)}, minmax(9px, 1fr))` }}
          onMouseLeave={() => setHovered(null)}
        >
          {weeks.map((week, wIdx) => (
            <div key={week[0]?.date ?? wIdx} className="grid grid-rows-7 gap-[3px]">
              {week.map((cell) => (
                <button
                  key={cell.date}
                  type="button"
                  onMouseEnter={() => setHovered(cell)}
                  onFocus={() => setHovered(cell)}
                  aria-label={`${cell.date}: ${formatCompactNumber(cell.totalTokens)} tokens`}
                  className={cn(
                    'aspect-square w-full min-w-[9px] rounded-[3px] transition-transform duration-150 hover:scale-125 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--primary-base)]',
                    hovered?.date === cell.date ? 'ring-1 ring-[var(--surface-foreground)]/60' : '',
                  )}
                  style={{ backgroundColor: getHeatmapCellColor(cell.level) }}
                />
              ))}
            </div>
          ))}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--surface-mutedForeground)]">
        <div className="min-h-[16px] tabular-nums">
          {hovered ? (
            <span>
              <strong className="font-semibold text-[var(--surface-foreground)]">{hovered.date}</strong>
              {' · '}
              {formatCurrencyAmount(hovered.costUsd, currency)}
              {' · '}
              {formatCompactNumber(hovered.totalTokens)} {t('usageInsights.units.tokens')}
              {' · '}
              {hovered.sessions} {t('usageInsights.units.sessions')}
            </span>
          ) : (
            <span>{t('usageInsights.heatmap.hoverHint')}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <span>{t('usageInsights.heatmap.less')}</span>
          {([0, 1, 2, 3, 4] as const).map((lvl) => (
            <span
              key={lvl}
              className="size-2.5 rounded-[2px]"
              style={{ backgroundColor: getHeatmapCellColor(lvl) }}
            />
          ))}
          <span>{t('usageInsights.heatmap.more')}</span>
        </div>
      </div>
    </StaggerCard>
  );
}

export function UsageOverviewPanel({
  data,
  isLoading,
  isFetching,
  error,
  range,
  onRangeChange,
  groupBy,
  onGroupByChange,
  provider,
  onProviderChange,
  model,
  onModelChange,
  project,
  onProjectChange,
  currency,
  onCurrencyChange,
  onResetFilters,
  onRetry,
}: UsageOverviewPanelProps): React.ReactElement {
  const { t } = useI18n();
  const [spendChartMode, setSpendChartMode] = React.useState<'cost' | 'tokens'>('cost');
  const [activityChartMode, setActivityChartMode] = React.useState<'sessions' | 'turns'>('turns');

  const hasActiveFilters = Boolean(provider || model || project);

  const rangeOptions = React.useMemo(
    () => [
      { value: '24h' as const, label: t('usageInsights.range.24h') },
      { value: '7d' as const, label: t('usageInsights.range.7d') },
      { value: '30d' as const, label: t('usageInsights.range.30d') },
      { value: '90d' as const, label: t('usageInsights.range.90d') },
    ],
    [t],
  );

  const groupByOptions = React.useMemo(
    () => [
      { value: 'total' as const, label: t('usageInsights.groupBy.total') },
      { value: 'provider' as const, label: t('usageInsights.groupBy.provider') },
      { value: 'model' as const, label: t('usageInsights.groupBy.model') },
      { value: 'project' as const, label: t('usageInsights.groupBy.project') },
    ],
    [t],
  );

  const formatCost = useEvent((val: number) => formatCurrencyAmount(val, currency));
  const formatTokens = useEvent((val: number) => formatCompactNumber(val));
  const formatInt = useEvent((val: number) => Math.round(val).toLocaleString());

  const handleSelectModel = useEvent((modelId: string) => {
    onModelChange(model === modelId ? null : modelId);
  });

  const handleSelectProject = useEvent((projectDir: string) => {
    onProjectChange(project === projectDir ? null : projectDir);
  });

  const summary = data?.summary;
  const previous = data?.previousPeriod;
  const tokenBreakdown = React.useMemo(() => {
    if (!summary || summary.totalTokens <= 0) return [];
    const total = summary.totalTokens;
    return [
      { key: 'input', label: t('usageInsights.tokens.input'), value: summary.inputTokens, pct: (summary.inputTokens / total) * 100, color: 'var(--primary-base)' },
      { key: 'output', label: t('usageInsights.tokens.output'), value: summary.outputTokens, pct: (summary.outputTokens / total) * 100, color: 'var(--status-info)' },
      { key: 'reasoning', label: t('usageInsights.tokens.reasoning'), value: summary.reasoningTokens, pct: (summary.reasoningTokens / total) * 100, color: 'var(--status-warning)' },
      { key: 'cacheRead', label: t('usageInsights.tokens.cacheRead'), value: summary.cacheReadTokens, pct: (summary.cacheReadTokens / total) * 100, color: 'var(--status-success)' },
    ].filter((item) => item.value > 0);
  }, [summary, t]);

  const animKey = `${range}-${groupBy}-${provider ?? ''}-${model ?? ''}-${project ?? ''}-${spendChartMode}`;

  return (
    <div className="space-y-4">
      {/* macOS Filter Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[var(--interactive-border)]/70 bg-[var(--surface-elevated)]/80 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <UsageSegmentedControl
            options={rangeOptions}
            value={range}
            onChange={onRangeChange}
            layoutId="usage-range-pill"
            size="sm"
            ariaLabel={t('usageInsights.filters.range')}
          />

          <select
            aria-label={t('usageInsights.filters.provider')}
            value={provider ?? ''}
            onChange={(e) => onProviderChange(e.target.value || null)}
            className="h-8 rounded-xl border border-[var(--interactive-border)]/75 bg-[var(--surface-background)] px-2.5 text-xs font-medium text-[var(--surface-foreground)] outline-none transition-colors hover:border-[var(--interactive-border)] focus:ring-2 focus:ring-[var(--primary-base)]"
          >
            <option value="">{t('usageInsights.filters.allProviders')}</option>
            {(data?.availableFilters.providers ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>

          <select
            aria-label={t('usageInsights.filters.project')}
            value={project ?? ''}
            onChange={(e) => onProjectChange(e.target.value || null)}
            className="h-8 max-w-[180px] rounded-xl border border-[var(--interactive-border)]/75 bg-[var(--surface-background)] px-2.5 text-xs font-medium text-[var(--surface-foreground)] outline-none transition-colors hover:border-[var(--interactive-border)] focus:ring-2 focus:ring-[var(--primary-base)]"
          >
            <option value="">{t('usageInsights.filters.allProjects')}</option>
            {(data?.availableFilters.projects ?? []).map((p) => (
              <option key={p.dir} value={p.dir}>
                {p.label}
              </option>
            ))}
          </select>

          {model ? (
            <button
              type="button"
              onClick={() => onModelChange(null)}
              className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[var(--primary-base)]/45 bg-[var(--primary-base)]/10 px-2.5 text-xs font-medium text-[var(--primary-base)] transition-colors hover:bg-[var(--primary-base)]/18"
            >
              <span className="max-w-[140px] truncate">{model}</span>
              <Icon name="close" className="size-3" />
            </button>
          ) : null}

          {hasActiveFilters ? (
            <button
              type="button"
              onClick={onResetFilters}
              className="inline-flex h-8 items-center gap-1 rounded-xl px-2 text-xs font-medium text-[var(--surface-mutedForeground)] transition-colors hover:bg-[var(--interactive-hover)] hover:text-[var(--surface-foreground)]"
            >
              <Icon name="close" className="size-3.5" />
              <span>{t('usageInsights.filters.reset')}</span>
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <UsageSegmentedControl
            options={groupByOptions}
            value={groupBy}
            onChange={onGroupByChange}
            layoutId="usage-groupby-pill"
            size="sm"
            ariaLabel={t('usageInsights.filters.groupBy')}
          />

          <div
            className="inline-flex items-center rounded-xl border border-[var(--interactive-border)]/65 bg-[var(--surface-muted)]/80 p-0.5"
            role="group"
            aria-label={t('usageInsights.filters.currency')}
          >
            {(['USD', 'CNY'] as const).map((code) => (
              <button
                key={code}
                type="button"
                onClick={() => onCurrencyChange(code)}
                className={cn(
                  'h-7 rounded-[9px] px-2 text-[11px] font-semibold transition-colors',
                  currency === code
                    ? 'bg-[var(--surface-elevated)] text-[var(--surface-foreground)] shadow-xs'
                    : 'text-[var(--surface-mutedForeground)] hover:text-[var(--surface-foreground)]',
                )}
              >
                {code === 'USD' ? '$ USD' : '¥ CNY'}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Preserve previous data if a refresh fails */}
      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--status-error)]/35 bg-[var(--status-error)]/10 px-4 py-3 text-xs text-[var(--status-error)]"
        >
          <div className="flex items-center gap-2">
            <Icon name="alert" className="size-4 shrink-0" />
            <span>{t('usageInsights.error.analyticsFailed')}</span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            {t('usageInsights.actions.retry')}
          </Button>
        </div>
      ) : null}

      {/* Initial loading skeleton */}
      {isLoading && !data ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {[0, 1].map((idx) => (
            <div
              key={idx}
              className="h-[310px] animate-pulse rounded-2xl border border-[var(--interactive-border)]/60 bg-[var(--surface-elevated)]/60 p-5"
            />
          ))}
        </div>
      ) : data && data.meta.emptyReason === 'no_opencode_db' ? (
        <StaggerCard index={0} className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
          <div className="flex size-11 items-center justify-center rounded-2xl bg-[var(--surface-muted)] text-[var(--surface-mutedForeground)]">
            <Icon name="database-2" className="size-5" />
          </div>
          <h3 className="mt-1 text-sm font-semibold text-[var(--surface-foreground)]">
            {t('usageInsights.empty.noDbTitle')}
          </h3>
          <p className="max-w-md text-xs text-[var(--surface-mutedForeground)]">
            {t('usageInsights.empty.noDbDescription')}
          </p>
        </StaggerCard>
      ) : data && summary ? (
        <>
          {/* Two Hero Measure Cards (Spend & Tokens + Sessions & Turns) */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Hero 1: Spend & Tokens */}
            <StaggerCard index={0} className={cn('p-5 transition-opacity', isFetching ? 'opacity-90' : 'opacity-100')}>
              <div className="mb-4 flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-[var(--surface-mutedForeground)]">
                      {t('usageInsights.cards.spendAndTokens')}
                    </span>
                    <DeltaPill
                      delta={spendChartMode === 'cost' ? previous?.costDeltaPct : previous?.tokensDeltaPct}
                      ariaLabel={t('usageInsights.delta.vsPrevious')}
                    />
                  </div>
                  <div className="mt-1.5 flex items-baseline gap-2.5">
                    <AnimatedNumber
                      value={spendChartMode === 'cost' ? summary.costUsd : summary.totalTokens}
                      format={spendChartMode === 'cost' ? formatCost : formatTokens}
                      className="text-[28px] font-semibold leading-none tracking-tight text-[var(--surface-foreground)]"
                    />
                    <span className="text-xs font-medium tabular-nums text-[var(--surface-mutedForeground)]">
                      {spendChartMode === 'cost'
                        ? `${formatCompactNumber(summary.totalTokens)} ${t('usageInsights.units.tokens')}`
                        : formatCurrencyAmount(summary.costUsd, currency)}
                    </span>
                  </div>
                </div>

                <div className="inline-flex items-center rounded-lg border border-[var(--interactive-border)]/60 bg-[var(--surface-muted)]/75 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setSpendChartMode('cost')}
                    className={cn(
                      'rounded-md px-2 py-1 font-medium transition-colors',
                      spendChartMode === 'cost'
                        ? 'bg-[var(--surface-elevated)] text-[var(--surface-foreground)] shadow-xs'
                        : 'text-[var(--surface-mutedForeground)] hover:text-[var(--surface-foreground)]',
                    )}
                  >
                    {t('usageInsights.metrics.cost')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSpendChartMode('tokens')}
                    className={cn(
                      'rounded-md px-2 py-1 font-medium transition-colors',
                      spendChartMode === 'tokens'
                        ? 'bg-[var(--surface-elevated)] text-[var(--surface-foreground)] shadow-xs'
                        : 'text-[var(--surface-mutedForeground)] hover:text-[var(--surface-foreground)]',
                    )}
                  >
                    {t('usageInsights.metrics.tokens')}
                  </button>
                </div>
              </div>

              <AnimatedBarPlot
                buckets={data.buckets}
                series={data.series}
                metric={spendChartMode}
                formatValue={spendChartMode === 'cost' ? formatCost : formatTokens}
                emptyLabel={t('usageInsights.empty.noRangeData')}
                animationKey={animKey}
              />

              {/* Compact token composition bar */}
              {tokenBreakdown.length > 0 ? (
                <div className="mt-4 space-y-2 border-t border-[var(--interactive-border)]/55 pt-3">
                  <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]">
                    {tokenBreakdown.map((seg) => (
                      <div
                        key={seg.key}
                        style={{ width: `${Math.max(1, seg.pct)}%`, backgroundColor: seg.color }}
                        className="h-full transition-all duration-300"
                      />
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-[var(--surface-mutedForeground)]">
                    <div className="flex flex-wrap items-center gap-3">
                      {tokenBreakdown.map((seg) => (
                        <span key={seg.key} className="inline-flex items-center gap-1">
                          <span className="size-1.5 rounded-full" style={{ backgroundColor: seg.color }} />
                          <span>{seg.label}</span>
                          <strong className="font-medium text-[var(--surface-foreground)]">
                            {formatCompactNumber(seg.value)}
                          </strong>
                        </span>
                      ))}
                    </div>
                    <span>
                      {t('usageInsights.tokens.cacheHit')}{' '}
                      <strong className="font-semibold text-[var(--status-success)]">
                        {Math.round(summary.cacheHitRate * 100)}%
                      </strong>
                    </span>
                  </div>
                </div>
              ) : null}
            </StaggerCard>

            {/* Hero 2: Sessions & Turns */}
            <StaggerCard index={1} className={cn('p-5 transition-opacity', isFetching ? 'opacity-90' : 'opacity-100')}>
              <div className="mb-4 flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-[var(--surface-mutedForeground)]">
                      {t('usageInsights.cards.sessionsAndTurns')}
                    </span>
                    <DeltaPill
                      delta={activityChartMode === 'turns' ? previous?.turnsDeltaPct : previous?.sessionsDeltaPct}
                      ariaLabel={t('usageInsights.delta.vsPrevious')}
                    />
                  </div>
                  <div className="mt-1.5 flex items-baseline gap-2.5">
                    <AnimatedNumber
                      value={activityChartMode === 'turns' ? summary.turns : summary.sessions}
                      format={formatInt}
                      className="text-[28px] font-semibold leading-none tracking-tight text-[var(--surface-foreground)]"
                    />
                    <span className="text-xs font-medium tabular-nums text-[var(--surface-mutedForeground)]">
                      {activityChartMode === 'turns'
                        ? `${summary.sessions.toLocaleString()} ${t('usageInsights.units.sessions')}`
                        : `${summary.turns.toLocaleString()} ${t('usageInsights.units.turns')}`}
                    </span>
                  </div>
                </div>

                <div className="inline-flex items-center rounded-lg border border-[var(--interactive-border)]/60 bg-[var(--surface-muted)]/75 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setActivityChartMode('turns')}
                    className={cn(
                      'rounded-md px-2 py-1 font-medium transition-colors',
                      activityChartMode === 'turns'
                        ? 'bg-[var(--surface-elevated)] text-[var(--surface-foreground)] shadow-xs'
                        : 'text-[var(--surface-mutedForeground)] hover:text-[var(--surface-foreground)]',
                    )}
                  >
                    {t('usageInsights.metrics.turns')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActivityChartMode('sessions')}
                    className={cn(
                      'rounded-md px-2 py-1 font-medium transition-colors',
                      activityChartMode === 'sessions'
                        ? 'bg-[var(--surface-elevated)] text-[var(--surface-foreground)] shadow-xs'
                        : 'text-[var(--surface-mutedForeground)] hover:text-[var(--surface-foreground)]',
                    )}
                  >
                    {t('usageInsights.metrics.sessions')}
                  </button>
                </div>
              </div>

              <AnimatedBarPlot
                buckets={data.buckets}
                series={data.series}
                metric={activityChartMode}
                formatValue={formatInt}
                emptyLabel={t('usageInsights.empty.noRangeData')}
                animationKey={`${animKey}-${activityChartMode}`}
              />

              {/* Efficiency metrics footer */}
              <div className="mt-4 grid grid-cols-3 gap-2 border-t border-[var(--interactive-border)]/55 pt-3 text-xs tabular-nums">
                <div>
                  <div className="text-[11px] text-[var(--surface-mutedForeground)]">
                    {t('usageInsights.metrics.avgTokensPerTurn')}
                  </div>
                  <div className="mt-0.5 font-semibold text-[var(--surface-foreground)]">
                    {formatCompactNumber(summary.avgTokensPerTurn)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[var(--surface-mutedForeground)]">
                    {t('usageInsights.metrics.avgCostPerSession')}
                  </div>
                  <div className="mt-0.5 font-semibold text-[var(--surface-foreground)]">
                    {formatCurrencyAmount(summary.avgCostPerSession, currency)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[var(--surface-mutedForeground)]">
                    {t('usageInsights.metrics.activeProviders')}
                  </div>
                  <div className="mt-0.5 font-semibold text-[var(--surface-foreground)]">
                    {data.providers.length}
                  </div>
                </div>
              </div>
            </StaggerCard>
          </div>

          {/* Drilldown Leaderboards: Models & Projects */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Models leaderboard */}
            <StaggerCard index={2} className="p-5">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-[14px] font-semibold tracking-tight text-[var(--surface-foreground)]">
                    {t('usageInsights.leaderboards.models')}
                  </h3>
                  <p className="text-xs text-[var(--surface-mutedForeground)]">
                    {t('usageInsights.leaderboards.clickToFilter')}
                  </p>
                </div>
                <span className="rounded-full bg-[var(--surface-muted)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--surface-mutedForeground)]">
                  {data.models.length}
                </span>
              </div>

              {data.models.length === 0 ? (
                <p className="py-8 text-center text-xs text-[var(--surface-mutedForeground)]">
                  {t('usageInsights.empty.noRangeData')}
                </p>
              ) : (
                <div className="space-y-1.5">
                  {data.models.slice(0, 8).map((row) => {
                    const selected = model === row.id;
                    return (
                      <button
                        key={`${row.providerId}:${row.id}`}
                        type="button"
                        onClick={() => handleSelectModel(row.id)}
                        className={cn(
                          'group relative flex w-full flex-col gap-1.5 overflow-hidden rounded-xl border px-3 py-2 text-left transition-colors',
                          selected
                            ? 'border-[var(--primary-base)]/55 bg-[var(--interactive-selection)]/80'
                            : 'border-transparent bg-[var(--surface-subtle)]/55 hover:border-[var(--interactive-border)]/70 hover:bg-[var(--interactive-hover)]/65',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-xs font-semibold text-[var(--surface-foreground)]">
                              {row.label}
                            </span>
                            <span className="shrink-0 rounded-md bg-[var(--surface-muted)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--surface-mutedForeground)]">
                              {row.providerLabel}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 text-xs tabular-nums">
                            <span className="font-semibold text-[var(--surface-foreground)]">
                              {formatCurrencyAmount(row.costUsd, currency)}
                            </span>
                            <span className="w-8 text-right text-[11px] text-[var(--surface-mutedForeground)]">
                              {formatPercentShare(row.share)}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums text-[var(--surface-mutedForeground)]">
                          <span>
                            {formatCompactNumber(row.totalTokens)} {t('usageInsights.units.tokens')} · {row.turns}{' '}
                            {t('usageInsights.units.turns')}
                          </span>
                          <span>
                            {row.sessions} {t('usageInsights.units.sessions')}
                          </span>
                        </div>

                        <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]">
                          <div
                            className="h-full rounded-full bg-[var(--primary-base)]/80 transition-all duration-300"
                            style={{ width: `${Math.max(2, Math.round(row.share * 100))}%` }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </StaggerCard>

            {/* Projects leaderboard */}
            <StaggerCard index={3} className="p-5">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-[14px] font-semibold tracking-tight text-[var(--surface-foreground)]">
                    {t('usageInsights.leaderboards.projects')}
                  </h3>
                  <p className="text-xs text-[var(--surface-mutedForeground)]">
                    {t('usageInsights.leaderboards.clickToFilter')}
                  </p>
                </div>
                <span className="rounded-full bg-[var(--surface-muted)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--surface-mutedForeground)]">
                  {data.projects.length}
                </span>
              </div>

              {data.projects.length === 0 ? (
                <p className="py-8 text-center text-xs text-[var(--surface-mutedForeground)]">
                  {t('usageInsights.empty.noRangeData')}
                </p>
              ) : (
                <div className="space-y-1.5">
                  {data.projects.slice(0, 8).map((row) => {
                    const selected = project === row.dir;
                    return (
                      <button
                        key={row.dir || '__unknown__'}
                        type="button"
                        disabled={!row.dir}
                        onClick={() => row.dir && handleSelectProject(row.dir)}
                        className={cn(
                          'group relative flex w-full flex-col gap-1.5 overflow-hidden rounded-xl border px-3 py-2 text-left transition-colors disabled:cursor-default',
                          selected
                            ? 'border-[var(--primary-base)]/55 bg-[var(--interactive-selection)]/80'
                            : 'border-transparent bg-[var(--surface-subtle)]/55 hover:border-[var(--interactive-border)]/70 hover:bg-[var(--interactive-hover)]/65',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Icon name="folder-open" className="size-3.5 shrink-0 text-[var(--surface-mutedForeground)]" />
                            <span className="truncate text-xs font-semibold text-[var(--surface-foreground)]">
                              {row.label}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 text-xs tabular-nums">
                            <span className="font-semibold text-[var(--surface-foreground)]">
                              {formatCurrencyAmount(row.costUsd, currency)}
                            </span>
                            <span className="w-8 text-right text-[11px] text-[var(--surface-mutedForeground)]">
                              {formatPercentShare(row.share)}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums text-[var(--surface-mutedForeground)]">
                          <span className="truncate">{row.dir || t('usageInsights.leaderboards.unknownProject')}</span>
                          <span className="shrink-0">
                            {formatCompactNumber(row.totalTokens)} · {row.sessions} {t('usageInsights.units.sessions')}
                          </span>
                        </div>

                        <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]">
                          <div
                            className="h-full rounded-full bg-[var(--status-info)]/85 transition-all duration-300"
                            style={{ width: `${Math.max(2, Math.round(row.share * 100))}%` }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </StaggerCard>
          </div>

          {/* 53-week Activity Heatmap */}
          <ActivityHeatmapCard
            cells={data.heatmap}
            activeDays={summary.activeDays}
            currentStreakDays={summary.currentStreakDays}
            longestStreakDays={summary.longestStreakDays}
            backfilling={data.meta.backfilling}
            currency={currency}
          />
        </>
      ) : null}
    </div>
  );
}
