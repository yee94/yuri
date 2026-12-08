import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { ModelLogo } from '@/components/ui/ModelLogo';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { useI18n } from '@/lib/i18n';
import type {
  UsageAnalyticsBucket,
  UsageAnalyticsCurrency,
  UsageAnalyticsGroupBy,
  UsageAnalyticsHeatmapCell,
  UsageAnalyticsRange,
  UsageAnalyticsResponse,
} from '@/types/usageAnalytics';
import { buildModelProviderIndex } from '@/lib/usage/seriesColors';
import {
  formatCompactNumber,
  formatCurrencyAmount,
  formatDeltaPercent,
  formatPercentShare,
  getSeriesColor,
} from './UsageFormatters';
import { AnimatedNumber, UsageBarPlot } from './UsageMotion';

interface UsageOverviewPanelProps {
  data: UsageAnalyticsResponse | undefined;
  isLoading: boolean;
  error: Error | null;
  isIos: boolean;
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

const RANGE_KEYS = ['24h', '7d', '30d', '90d'] as const;
const GROUP_KEYS = ['total', 'provider', 'model', 'project'] as const;
const IOS_HEATMAP_WEEKS = 18;

const formatInt = (value: number): string => Math.round(value).toLocaleString();

function buildHeatmapWeeks(cells: UsageAnalyticsHeatmapCell[]): Array<Array<UsageAnalyticsHeatmapCell | null>> {
  if (cells.length === 0) return [];
  const leading = new Date(`${cells[0].date}T00:00:00Z`).getUTCDay();
  const slots: Array<UsageAnalyticsHeatmapCell | null> = [...Array<null>(leading).fill(null), ...cells];
  while (slots.length % 7) slots.push(null);
  return Array.from({ length: slots.length / 7 }, (_, idx) => slots.slice(idx * 7, idx * 7 + 7));
}

function DeltaLine({ delta, label }: { delta: number | null | undefined; label: string }): React.ReactElement | null {
  const formatted = formatDeltaPercent(delta);
  if (!formatted) return null;
  const isUp = (delta ?? 0) >= 0;
  return (
    <div className={`us-delta ${isUp ? 'is-up' : 'is-down'}`}>
      {isUp
        ? <Icon name="arrow-right-up" className="size-[13px]" />
        : <Icon name="arrow-right-down" className="size-[13px]" />}
      <span>{label} {formatted}</span>
    </div>
  );
}

function ActivityHeatmapCard({
  cells,
  activeDays,
  currentStreakDays,
  backfilling,
  currency,
  isIos,
}: {
  cells: UsageAnalyticsHeatmapCell[];
  activeDays: number;
  currentStreakDays: number;
  backfilling: boolean;
  currency: UsageAnalyticsCurrency;
  isIos: boolean;
}): React.ReactElement {
  const { t, locale } = useI18n();
  const cardRef = React.useRef<HTMLElement | null>(null);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const scrubRef = React.useRef({ x: 0, y: 0, active: false, canScrub: false, lastDate: '' });
  const [hover, setHover] = React.useState<{ cell: UsageAnalyticsHeatmapCell; x: number; y: number } | null>(null);

  const weeks = React.useMemo(() => {
    const all = buildHeatmapWeeks(cells);
    return isIos ? all.slice(-IOS_HEATMAP_WEEKS) : all;
  }, [cells, isIos]);
  const cellByDate = React.useMemo(() => {
    const map = new Map<string, UsageAnalyticsHeatmapCell>();
    for (const cell of cells) map.set(cell.date, cell);
    return map;
  }, [cells]);
  const monthFormatter = React.useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' }),
    [locale],
  );
  const showCellElement = (target: HTMLElement, cell: UsageAnalyticsHeatmapCell) => {
    const card = cardRef.current;
    if (!card) return;
    const cardRect = card.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const half = 92;
    const x = Math.max(half, Math.min(cardRect.width - half, rect.left - cardRect.left + rect.width / 2));
    setHover({ cell, x, y: rect.top - cardRect.top - 8 });
  };
  const showCell = (event: React.SyntheticEvent<HTMLElement>, cell: UsageAnalyticsHeatmapCell) => {
    showCellElement(event.currentTarget, cell);
  };
  const scrubAtPoint = (clientX: number, clientY: number) => {
    const hit = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-hm-date]');
    const date = hit?.dataset.hmDate;
    if (!hit || !date || date === scrubRef.current.lastDate) return;
    const cell = cellByDate.get(date);
    if (!cell) return;
    scrubRef.current.lastDate = date;
    showCellElement(hit, cell);
  };
  const handleTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    const scrollEl = scrollRef.current;
    scrubRef.current.x = touch.clientX;
    scrubRef.current.y = touch.clientY;
    scrubRef.current.active = false;
    scrubRef.current.canScrub = !scrollEl || scrollEl.scrollWidth <= scrollEl.clientWidth + 2;
    scrubRef.current.lastDate = hover?.cell.date ?? '';
  };
  const handleTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
    if (!scrubRef.current.canScrub || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!scrubRef.current.active) {
      const dx = Math.abs(touch.clientX - scrubRef.current.x);
      const dy = Math.abs(touch.clientY - scrubRef.current.y);
      if (dx <= 6 || dx <= dy) return;
      scrubRef.current.active = true;
    }
    scrubAtPoint(touch.clientX, touch.clientY);
  };
  const handleTouchEnd = () => {
    scrubRef.current.active = false;
  };
  const peak = React.useMemo(() => {
    let best: UsageAnalyticsHeatmapCell | null = null;
    for (const cell of cells) {
      if (cell.totalTokens > 0 && (!best || cell.totalTokens > best.totalTokens)) best = cell;
    }
    return best;
  }, [cells]);

  return (
    <section ref={cardRef} className="us-card us-heatmap-card us-enter" style={{ animationDelay: '290ms' }}>
      <header className="us-hm-head">
        <div className="us-hm-title">
          <h3>{t('usageInsights.heatmap.title')}</h3>
        </div>
        <div className="us-hm-stats">
          {backfilling ? (
            <span className="us-hm-backfill">
              <Icon name="refresh" className="us-spin size-3" />
              {t('usageInsights.status.backfilling')}
            </span>
          ) : null}
          <span>
            <Icon name="calendar" className="size-3" />
            {t('usageInsights.heatmap.activeDays')} <b>{activeDays}</b>
          </span>
          <span>
            <Icon name="fire" className="us-warn-text size-3" />
            {t('usageInsights.heatmap.currentStreak')} <b>{currentStreakDays}</b>
          </span>
          {!isIos && peak ? (
            <span>
              {t('usageInsights.heatmap.peak')} <b>{peak.date}</b> ({formatCompactNumber(peak.totalTokens)})
            </span>
          ) : null}
        </div>
      </header>

      <div ref={scrollRef} className="us-hm-scroll" onScroll={() => setHover(null)}>
        <div
          className="us-hm-grid"
          style={{ gridTemplateColumns: `repeat(${weeks.length}, minmax(0, 1fr))` }}
          onMouseLeave={() => setHover(null)}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
        >
          {weeks.map((week, weekIdx) => {
            const monthStart = weekIdx < weeks.length - 2 ? week.find((cell) => cell?.date.endsWith('-01')) : undefined;
            return (
              <div key={week.find(Boolean)?.date ?? weekIdx} className="us-hm-week">
                {week.map((cell, dayIdx) => (cell ? (
                  <button
                    key={cell.date}
                    type="button"
                    data-hm-date={cell.date}
                    className={`us-hm-cell us-hm-l${cell.level}${hover?.cell.date === cell.date ? ' is-active' : ''}`}
                    aria-label={`${cell.date}: ${formatCompactNumber(cell.totalTokens)} ${t('usageInsights.units.tokens')}`}
                    onMouseEnter={(event) => showCell(event, cell)}
                    onFocus={(event) => showCell(event, cell)}
                    onBlur={() => setHover(null)}
                    onClick={(event) => showCell(event, cell)}
                  />
                ) : (
                  <span key={`pad-${dayIdx}`} className="us-hm-pad" aria-hidden="true" />
                )))}
                <span className="us-hm-month">
                  {monthStart ? monthFormatter.format(new Date(`${monthStart.date}T00:00:00Z`)) : ''}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {hover ? (
        <div className="us-hm-tip" role="tooltip" style={{ left: hover.x, top: hover.y }}>
          <span>{hover.cell.date}</span>
          <strong>{formatCompactNumber(hover.cell.totalTokens)} {t('usageInsights.units.tokens')}</strong>
          <small>
            {formatCurrencyAmount(hover.cell.costUsd, currency)} · {hover.cell.sessions} {t('usageInsights.units.sessions')}
          </small>
        </div>
      ) : null}

      <footer className="us-hm-foot">
        <span>{t('usageInsights.heatmap.hoverHint')}</span>
        <div className="us-hm-scale" aria-hidden="true">
          <small>{t('usageInsights.heatmap.less')}</small>
          <i className="us-hm-l0" />
          <i className="us-hm-l1" />
          <i className="us-hm-l2" />
          <i className="us-hm-l3" />
          <i className="us-hm-l4" />
          <small>{t('usageInsights.heatmap.more')}</small>
        </div>
      </footer>
    </section>
  );
}

export function UsageOverviewPanel({
  data,
  isLoading,
  error,
  isIos,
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
  const [soloKey, setSoloKey] = React.useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = React.useState<string | null>(null);
  const [activeIndex, setActiveIndex] = React.useState<number | null>(null);

  const hasActiveFilters = Boolean(provider || model || project);
  const summary = data?.summary;
  const previous = data?.previousPeriod;
  const formatCost = (value: number) => formatCurrencyAmount(value, currency);
  const deltaLabel = t('usageInsights.delta.vsPreviousShort');

  const changeGroupBy = (next: UsageAnalyticsGroupBy) => {
    setSoloKey(null);
    onGroupByChange(next);
  };

  const describeCostBucket = (bucket: UsageAnalyticsBucket) => (
    `${formatCost(bucket.totalCostUsd)} · ${formatCompactNumber(bucket.totalTokens)}`
  );
  const describeSessionBucket = (bucket: UsageAnalyticsBucket) => (
    `${formatInt(bucket.sessions)} ${t('usageInsights.units.sessions')} · ${formatInt(bucket.turns)} ${t('usageInsights.units.turns')}`
  );

  const modelProviders = React.useMemo(
    () => buildModelProviderIndex(data?.models),
    [data?.models],
  );
  const seriesGroupBy = data?.meta.groupBy ?? groupBy;

  const plotSharedProps = {
    groupBy: seriesGroupBy,
    modelProviders,
    currentSuffix: ` · ${t('usageInsights.range.current')}`,
    emptyLabel: t('usageInsights.empty.noRangeData'),
    soloKey,
    onSoloChange: setSoloKey,
    hoveredKey,
    onHoveredChange: setHoveredKey,
    activeIndex,
    onActiveIndexChange: setActiveIndex,
  };

  return (
    <div className="us-stack">
      <div className="us-controls us-enter" style={{ animationDelay: '30ms' }}>
        <div className="us-filter-pills">
          <div className="us-pill-group" role="group" aria-label={t('usageInsights.filters.range')}>
            {RANGE_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                className={`us-chip-btn${range === key ? ' is-on' : ''}`}
                aria-pressed={range === key}
                onClick={() => {
                  if (range === key) return;
                  setActiveIndex(null);
                  onRangeChange(key);
                }}
              >
                {t(`usageInsights.range.${key}`)}
              </button>
            ))}
          </div>

          <div className="us-filter-scroll">
            <label className={`us-select-pill${provider ? ' is-active' : ''}`}>
              <select
                aria-label={t('usageInsights.filters.provider')}
                value={provider ?? ''}
                onChange={(event) => {
                  setSoloKey(null);
                  onProviderChange(event.target.value || null);
                }}
              >
                <option value="">{t('usageInsights.filters.allProviders')}</option>
                {(data?.availableFilters.providers ?? []).map((item) => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
              <Icon name="arrow-down-s" className="us-select-caret" />
            </label>

            <label className={`us-select-pill${project ? ' is-active' : ''}`}>
              <select
                aria-label={t('usageInsights.filters.project')}
                value={project ?? ''}
                onChange={(event) => {
                  setSoloKey(null);
                  onProjectChange(event.target.value || null);
                }}
              >
                <option value="">{t('usageInsights.filters.allProjects')}</option>
                {(data?.availableFilters.projects ?? []).map((item) => (
                  <option key={item.dir} value={item.dir}>{item.label}</option>
                ))}
              </select>
              <Icon name="arrow-down-s" className="us-select-caret" />
            </label>

            <button
              type="button"
              className="us-pill-toggle"
              aria-label={t('usageInsights.filters.currency')}
              onClick={() => onCurrencyChange(currency === 'USD' ? 'CNY' : 'USD')}
            >
              <Icon name="wallet-3" className="size-3" />
              <span>{currency === 'USD' ? 'USD $' : 'CNY ¥'}</span>
            </button>

            {hasActiveFilters ? (
              <button type="button" className="us-clear-pill" onClick={onResetFilters}>
                <Icon name="close" className="size-3" />
                <span>{t('usageInsights.filters.reset')}</span>
              </button>
            ) : null}
          </div>
        </div>

        <div className="us-group-control" role="group" aria-label={t('usageInsights.filters.groupBy')}>
          {!isIos ? <span className="us-group-label">{t('usageInsights.filters.groupBy')}</span> : null}
          <div className="us-mini-seg">
            {GROUP_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                className={groupBy === key ? 'is-on' : ''}
                aria-pressed={groupBy === key}
                onClick={() => changeGroupBy(key)}
              >
                {t(`usageInsights.groupBy.${key}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {model ? (
        <div className="us-active-banner us-enter" style={{ animationDelay: '50ms' }}>
          <span>{t('usageInsights.filters.modelOnly', { model })}</span>
          <button type="button" onClick={() => onModelChange(null)}>
            {t('usageInsights.filters.reset')}
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="us-alert" role="alert">
          <span>{t('usageInsights.error.analyticsFailed')}</span>
          <button type="button" onClick={onRetry}>{t('usageInsights.actions.retry')}</button>
        </div>
      ) : null}

      {isLoading && !data ? (
        <>
          <div className="us-skeleton" />
          <div className="us-skeleton" />
        </>
      ) : data && data.meta.emptyReason === 'no_opencode_db' ? (
        <section className="us-card us-empty us-enter">
          <span className="us-empty-icon"><Icon name="database-2" className="size-5" /></span>
          <h3>{t('usageInsights.empty.noDbTitle')}</h3>
          <p>{t('usageInsights.empty.noDbDescription')}</p>
        </section>
      ) : data && summary ? (
        <>
          <section className="us-card us-measure us-enter" style={{ animationDelay: '70ms' }}>
            <div className="us-measure-lead">
              <div className="us-measure-eyebrow">
                <span>{t('usageInsights.cards.spendAndTokens')}</span>
                <span className="us-meta-tag">{t(`usageInsights.range.${range === 'all' ? '90d' : range}`)}</span>
              </div>
              <div className="us-hero-num">
                <b><AnimatedNumber value={summary.costUsd} format={formatCost} /></b>
                <span>
                  <AnimatedNumber value={summary.totalTokens} format={formatCompactNumber} /> {t('usageInsights.units.tokens')}
                </span>
              </div>
              <DeltaLine delta={previous?.costDeltaPct} label={deltaLabel} />
              <div className="us-facts">
                <div>
                  <small>{t('usageInsights.tokens.input')}</small>
                  <b>{formatCompactNumber(summary.inputTokens)}</b>
                </div>
                <div>
                  <small>{t('usageInsights.tokens.output')}</small>
                  <b>{formatCompactNumber(summary.outputTokens)}</b>
                </div>
                <div>
                  <small>{t('usageInsights.tokens.reasoning')}</small>
                  <b>{formatCompactNumber(summary.reasoningTokens)}</b>
                </div>
                <div>
                  <small>{t('usageInsights.tokens.cacheHit')}</small>
                  <b className="us-good-text">{(summary.cacheHitRate * 100).toFixed(1)}%</b>
                </div>
              </div>
            </div>
            <div className="us-measure-chart">
              <UsageBarPlot
                {...plotSharedProps}
                buckets={data.buckets}
                series={data.series}
                metric="cost"
                formatValue={formatCost}
                describeBucket={describeCostBucket}
              />
            </div>
          </section>

          <section className="us-card us-measure us-enter" style={{ animationDelay: '130ms' }}>
            <div className="us-measure-lead">
              <div className="us-measure-eyebrow">
                <span>{t('usageInsights.cards.sessionsAndTurns')}</span>
              </div>
              <div className="us-hero-num">
                <b><AnimatedNumber value={summary.sessions} format={formatInt} /></b>
                <span>
                  {t('usageInsights.units.sessions')} · <AnimatedNumber value={summary.turns} format={formatInt} /> {t('usageInsights.units.turns')}
                </span>
              </div>
              <DeltaLine delta={previous?.sessionsDeltaPct} label={deltaLabel} />
              <div className="us-facts">
                <div>
                  <small>{t('usageInsights.metrics.avgTurnsPerSession')}</small>
                  <b>{summary.sessions > 0 ? (summary.turns / summary.sessions).toFixed(1) : '0'}</b>
                </div>
                <div>
                  <small>{t('usageInsights.metrics.errors')}</small>
                  <b className={summary.errors > 0 ? 'us-warn-text' : undefined}>{formatInt(summary.errors)}</b>
                </div>
                <div>
                  <small>{t('usageInsights.metrics.avgCostPerSession')}</small>
                  <b>{formatCost(summary.avgCostPerSession)}</b>
                </div>
              </div>
            </div>
            <div className="us-measure-chart">
              <UsageBarPlot
                {...plotSharedProps}
                buckets={data.buckets}
                series={data.series}
                metric="sessions"
                formatValue={formatInt}
                describeBucket={describeSessionBucket}
              />
            </div>
          </section>

          <div className="us-split-grid">
            <section className="us-card us-list-card us-enter" style={{ animationDelay: '190ms' }}>
              <header className="us-card-head">
                <div>
                  <h3>{t('usageInsights.leaderboards.models')}</h3>
                </div>
                <span className="us-count-pill">
                  {t('usageInsights.leaderboards.modelCount', { count: data.models.length })}
                </span>
              </header>
              {data.models.length === 0 ? (
                <p className="us-rank-empty">{t('usageInsights.empty.noRangeData')}</p>
              ) : (
                <div className="us-rank-list">
                  {data.models.slice(0, 8).map((row, idx) => {
                    const isPicked = model === row.id;
                    const cacheDenom = row.inputTokens + row.cacheReadTokens;
                    const cacheHit = cacheDenom > 0 ? Math.round((row.cacheReadTokens / cacheDenom) * 100) : 0;
                    return (
                      <button
                        key={`${row.providerId}:${row.id}`}
                        type="button"
                        className={`us-rank-row${isPicked ? ' is-picked' : ''}`}
                        onClick={() => onModelChange(isPicked ? null : row.id)}
                      >
                        <div className="us-rank-top">
                          <div className="us-rank-id">
                            <span className="us-logo us-logo-sm" aria-hidden="true">
                              <ModelLogo
                                modelId={row.id}
                                providerId={row.providerId}
                                className="us-logo-mark"
                                fallback={<ProviderLogo providerId={row.providerId} className="us-logo-mark" />}
                              />
                            </span>
                            <div className="us-rank-name">
                              <strong>{row.label}</strong>
                              <small>
                                {row.providerLabel} · {formatInt(row.turns)} {t('usageInsights.units.turns')} · {t('usageInsights.tokens.cacheHit')} {cacheHit}%
                              </small>
                            </div>
                          </div>
                          <div className="us-rank-val">
                            <strong>{formatCost(row.costUsd)}</strong>
                            <small>{formatCompactNumber(row.totalTokens)} · {formatPercentShare(row.share)}</small>
                          </div>
                        </div>
                        <div className="us-share-track">
                          <u
                            style={{
                              width: `${Math.max(3, Math.round(row.share * 100))}%`,
                              background: getSeriesColor({
                                key: row.id,
                                label: row.label,
                                providerId: row.providerId,
                                dimension: 'model',
                              }),
                              animationDelay: `${220 + idx * 45}ms`,
                            }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="us-card us-list-card us-enter" style={{ animationDelay: '240ms' }}>
              <header className="us-card-head">
                <div>
                  <h3>{t('usageInsights.leaderboards.projects')}</h3>
                </div>
                <span className="us-count-pill">
                  {t('usageInsights.leaderboards.projectCount', { count: data.projects.length })}
                </span>
              </header>
              {data.projects.length === 0 ? (
                <p className="us-rank-empty">{t('usageInsights.empty.noRangeData')}</p>
              ) : (
                <div className="us-rank-list">
                  {data.projects.slice(0, 8).map((row, idx) => {
                    const isPicked = project === row.dir;
                    return (
                      <button
                        key={row.dir || '__unknown__'}
                        type="button"
                        disabled={!row.dir}
                        className={`us-rank-row${isPicked ? ' is-picked' : ''}`}
                        onClick={() => row.dir && onProjectChange(isPicked ? null : row.dir)}
                      >
                        <div className="us-rank-top">
                          <div className="us-rank-id">
                            <span className="us-folder-badge" aria-hidden="true">
                              <Icon name="folder" className="size-[13px]" />
                            </span>
                            <div className="us-rank-name">
                              <strong>{row.label || t('usageInsights.leaderboards.unknownProject')}</strong>
                              <small>
                                {formatInt(row.sessions)} {t('usageInsights.units.sessions')} · {formatInt(row.turns)} {t('usageInsights.units.turns')}
                              </small>
                            </div>
                          </div>
                          <div className="us-rank-val">
                            <strong>{formatCost(row.costUsd)}</strong>
                            <small>{formatCompactNumber(row.totalTokens)} · {formatPercentShare(row.share)}</small>
                          </div>
                        </div>
                        <div className="us-share-track">
                          <u
                            style={{
                              width: `${Math.max(3, Math.round(row.share * 100))}%`,
                              background: getSeriesColor({
                                key: row.dir || '__unknown__',
                                label: row.label,
                                dimension: 'project',
                              }),
                              animationDelay: `${260 + idx * 45}ms`,
                            }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          <ActivityHeatmapCard
            cells={data.heatmap}
            activeDays={summary.activeDays}
            currentStreakDays={summary.currentStreakDays}
            backfilling={data.meta.backfilling}
            currency={currency}
            isIos={isIos}
          />
        </>
      ) : null}
    </div>
  );
}
