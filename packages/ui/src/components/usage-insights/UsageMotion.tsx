import React from 'react';
import { useReducedMotion } from 'motion/react';
import type {
  UsageAnalyticsBucket,
  UsageAnalyticsGroupBy,
  UsageAnalyticsSeriesItem,
} from '@/types/usageAnalytics';
import { getSeriesColor } from './UsageFormatters';

/** Counts up from 0 on mount (entrance choreography), then tweens between values. */
export function AnimatedNumber({
  value,
  format,
}: {
  value: number;
  format: (n: number) => string;
}): React.ReactElement {
  const prefersReduced = useReducedMotion();
  const [displayed, setDisplayed] = React.useState(() => (prefersReduced ? value : 0));
  const previousRef = React.useRef(prefersReduced ? value : 0);

  React.useEffect(() => {
    const startVal = previousRef.current;
    previousRef.current = value;
    if (prefersReduced || typeof window === 'undefined' || startVal === value) {
      setDisplayed(value);
      return;
    }

    let rafId = 0;
    const duration = 680;
    const startTime = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplayed(startVal + (value - startVal) * eased);
      if (t < 1) {
        rafId = window.requestAnimationFrame(step);
      } else {
        setDisplayed(value);
      }
    };
    rafId = window.requestAnimationFrame(step);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [value, prefersReduced]);

  return <>{format(displayed)}</>;
}

export interface UsageSegmentOption<T extends string> {
  value: T;
  label: string;
  dot?: boolean;
}

/** Two-option Apple segmented control with a spring-sliding thumb. */
export function UsageSegment<T extends string>({
  options,
  value,
  onChange,
  variant,
  ariaLabel,
}: {
  options: readonly [UsageSegmentOption<T>, UsageSegmentOption<T>];
  value: T;
  onChange: (next: T) => void;
  variant: 'mac' | 'ios';
  ariaLabel: string;
}): React.ReactElement {
  const isRight = value === options[1].value;
  return (
    <div className={`us-seg us-seg-${variant}`} role="tablist" aria-label={ariaLabel}>
      <span className={`us-seg-thumb${isRight ? ' is-right' : ''}`} aria-hidden="true" />
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            className={active ? 'is-on' : ''}
            onClick={() => onChange(opt.value)}
          >
            <span>{opt.label}</span>
            {opt.dot ? <i className="us-seg-dot" aria-hidden="true" /> : null}
          </button>
        );
      })}
    </div>
  );
}

export interface UsageBarPlotProps {
  buckets: UsageAnalyticsBucket[];
  series: UsageAnalyticsSeriesItem[];
  groupBy?: UsageAnalyticsGroupBy;
  modelProviders?: ReadonlyMap<string, string>;
  metric: 'cost' | 'sessions';
  formatValue: (value: number) => string;
  describeBucket: (bucket: UsageAnalyticsBucket) => string;
  emptyLabel: string;
  currentSuffix: string;
  soloKey: string | null;
  onSoloChange: (key: string | null) => void;
  hoveredKey: string | null;
  onHoveredChange: (key: string | null) => void;
  activeIndex: number | null;
  onActiveIndexChange: (index: number | null) => void;
}

function readSeriesValue(bucket: UsageAnalyticsBucket, key: string, metric: 'cost' | 'sessions'): number {
  const cell = bucket.breakdown?.[key];
  if (!cell) return 0;
  return metric === 'cost' ? cell.costUsd : cell.sessions;
}

function readBucketValue(bucket: UsageAnalyticsBucket, metric: 'cost' | 'sessions'): number {
  return metric === 'cost' ? bucket.totalCostUsd : bucket.sessions;
}

export function UsageBarPlot({
  buckets,
  series,
  groupBy,
  modelProviders,
  metric,
  formatValue,
  describeBucket,
  emptyLabel,
  currentSuffix,
  soloKey,
  onSoloChange,
  hoveredKey,
  onHoveredChange,
  activeIndex,
  onActiveIndexChange,
}: UsageBarPlotProps): React.ReactElement {
  const isGrouped = series.length > 0 && !(series.length === 1 && series[0]?.key === 'total');
  const solo = isGrouped && soloKey && series.some((s) => s.key === soloKey) ? soloKey : null;

  const legend = React.useMemo(() => {
    if (!isGrouped) return [];
    let grand = 0;
    const totals = series.map((s) => {
      let sum = 0;
      for (const bucket of buckets) sum += readSeriesValue(bucket, s.key, metric);
      grand += sum;
      return sum;
    });
    return series.map((s, idx) => ({
      key: s.key,
      label: s.label,
      color: getSeriesColor({
        key: s.key,
        label: s.label,
        providerId: groupBy === 'model' ? modelProviders?.get(s.key) : undefined,
        dimension: groupBy,
      }),
      total: totals[idx] ?? 0,
      share: grand > 0 ? Math.round(((totals[idx] ?? 0) / grand) * 100) : 0,
    }));
  }, [isGrouped, series, buckets, metric, groupBy, modelProviders]);

  const valueOf = (bucket: UsageAnalyticsBucket): number => (
    solo ? readSeriesValue(bucket, solo, metric) : readBucketValue(bucket, metric)
  );

  let maxVal = 0;
  for (const bucket of buckets) maxVal = Math.max(maxVal, valueOf(bucket));
  const hasData = buckets.length > 0 && maxVal > 0;
  const scaleMax = Math.max(maxVal, Number.EPSILON);
  const lastIndex = buckets.length - 1;
  const inspected = activeIndex !== null ? buckets[activeIndex] ?? null : null;
  const stepLabelEvery = buckets.length <= 7 ? 1 : buckets.length <= 24 ? 4 : 5;
  const slotsRef = React.useRef<HTMLDivElement | null>(null);
  const scrubRef = React.useRef({ x: 0, y: 0, active: false, lastIndex: -1, suppressClickUntil: 0 });

  const selectIndexAtClientX = (clientX: number) => {
    const el = slotsRef.current;
    if (!el || buckets.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const idx = Math.max(0, Math.min(buckets.length - 1, Math.floor(((clientX - rect.left) / rect.width) * buckets.length)));
    if (scrubRef.current.lastIndex !== idx) {
      scrubRef.current.lastIndex = idx;
      onActiveIndexChange(idx);
    }
  };

  const handleTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    scrubRef.current.x = touch.clientX;
    scrubRef.current.y = touch.clientY;
    scrubRef.current.active = false;
    scrubRef.current.lastIndex = activeIndex ?? -1;
  };

  const handleTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!scrubRef.current.active) {
      const dx = Math.abs(touch.clientX - scrubRef.current.x);
      const dy = Math.abs(touch.clientY - scrubRef.current.y);
      if (dx <= 6 || dx <= dy) return;
      scrubRef.current.active = true;
    }
    selectIndexAtClientX(touch.clientX);
  };

  const handleTouchEnd = () => {
    if (scrubRef.current.active) {
      scrubRef.current.active = false;
      scrubRef.current.suppressClickUntil = performance.now() + 250;
    }
  };

  return (
    <div className="us-plot-wrap">
      {isGrouped ? (
        <div className={`us-legend${solo ? ' is-solo' : ''}`} role="list">
          {legend.map((item) => {
            const isOn = solo === item.key;
            return (
              <button
                key={item.key}
                type="button"
                className={`us-lg-item${isOn ? ' is-on' : ''}`}
                aria-pressed={isOn}
                onMouseEnter={() => onHoveredChange(item.key)}
                onMouseLeave={() => {
                  if (hoveredKey === item.key) onHoveredChange(null);
                }}
                onClick={() => onSoloChange(isOn ? null : item.key)}
              >
                <i style={{ background: item.color }} />
                <span>{item.label}</span>
                <em>{formatValue(item.total)}</em>
                <small>{item.share}%</small>
              </button>
            );
          })}
        </div>
      ) : null}

      {hasData ? (
        <div
          className={`us-plot${hoveredKey && !solo ? ' is-dimming' : ''}`}
          onMouseLeave={() => onActiveIndexChange(null)}
        >
          <div className="us-gl" style={{ top: '0%' }}><span>{formatValue(maxVal)}</span></div>
          <div className="us-gl" style={{ top: '50%' }}><span>{formatValue(maxVal / 2)}</span></div>
          <div className="us-gl" style={{ top: '100%' }}><span>0</span></div>

          <div
            ref={slotsRef}
            className="us-slots"
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchEnd}
          >
            {buckets.map((bucket, idx) => {
              const val = valueOf(bucket);
              const heightPct = Math.max(val > 0 ? 4 : 0, Math.round((val / scaleMax) * 100));
              const delayMs = Math.min(340, idx * 14);
              const isSelected = activeIndex === idx;
              const isNow = idx === lastIndex;
              return (
                <button
                  key={bucket.ts}
                  type="button"
                  className={`us-slot${isNow ? ' is-now' : ''}${isSelected ? ' is-selected' : ''}`}
                  aria-label={`${bucket.label}: ${formatValue(readBucketValue(bucket, metric))}`}
                  onMouseEnter={() => onActiveIndexChange(idx)}
                  onClick={() => {
                    if (performance.now() < scrubRef.current.suppressClickUntil) return;
                    onActiveIndexChange(isSelected ? null : idx);
                  }}
                >
                  {isGrouped ? (
                    <span
                      className="us-bar-stack"
                      style={{ height: `${heightPct}%`, animationDelay: `${delayMs}ms` }}
                    >
                      {legend
                        .filter((item) => !solo || item.key === solo)
                        .map((item) => {
                          const segVal = readSeriesValue(bucket, item.key, metric);
                          if (segVal <= 0) return null;
                          const denom = solo ? segVal : readBucketValue(bucket, metric) || 1;
                          const pct = Math.max(4, (segVal / denom) * 100);
                          const hi = !hoveredKey || hoveredKey === item.key;
                          return (
                            <u
                              key={item.key}
                              className={hi ? 'is-hi' : 'is-fade'}
                              style={{ height: `${pct}%`, background: item.color }}
                            />
                          );
                        })}
                    </span>
                  ) : (
                    <u
                      className="us-bar-solid"
                      style={{ height: `${heightPct}%`, animationDelay: `${delayMs}ms` }}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {inspected && activeIndex !== null ? (
            <div
              className="us-tooltip"
              style={{ left: `${Math.min(82, Math.max(18, ((activeIndex + 0.5) / buckets.length) * 100))}%` }}
            >
              <div className="us-tip-head">
                <strong>{inspected.label}{activeIndex === lastIndex ? currentSuffix : ''}</strong>
                <span>{describeBucket(inspected)}</span>
              </div>
              {isGrouped ? (
                <div className="us-tip-rows">
                  {legend
                    .filter((item) => (!solo || item.key === solo) && readSeriesValue(inspected, item.key, metric) > 0)
                    .slice(0, 4)
                    .map((item) => (
                      <div key={item.key} className="us-tip-row">
                        <span><i style={{ background: item.color }} />{item.label}</span>
                        <em>{formatValue(readSeriesValue(inspected, item.key, metric))}</em>
                      </div>
                    ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="us-plot-empty">{emptyLabel}</div>
      )}

      {hasData ? (
        <div className="us-axis">
          {buckets.map((bucket, idx) => {
            const show = idx === 0 || idx === lastIndex || idx % stepLabelEvery === 0;
            return (
              <span key={bucket.ts} className={idx === lastIndex ? 'is-now' : ''}>
                {show ? bucket.label : ''}
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
