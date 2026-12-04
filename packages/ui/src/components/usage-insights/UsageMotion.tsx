import React from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { useEvent } from '@reactuses/core';
import { cn } from '@/lib/utils';
import type {
  UsageAnalyticsBucket,
  UsageAnalyticsSeriesItem,
} from '@/types/usageAnalytics';
import { APPLE_SPRING, CARD_EASE, getSeriesColor } from './UsageFormatters';

export function AnimatedNumber({
  value,
  format,
  className,
}: {
  value: number;
  format: (n: number) => string;
  className?: string;
}): React.ReactElement {
  const prefersReduced = useReducedMotion();
  const [displayed, setDisplayed] = React.useState(value);
  const previousRef = React.useRef(value);

  React.useEffect(() => {
    const startVal = previousRef.current;
    previousRef.current = value;
    if (prefersReduced || typeof window === 'undefined' || startVal === value) {
      setDisplayed(value);
      return;
    }

    let rafId = 0;
    const duration = 560;
    const startTime = performance.now();

    const step = (now: number) => {
      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / duration);
      // Cubic ease-out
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

  return <span className={cn('tabular-nums', className)}>{format(displayed)}</span>;
}

export function StaggerCard({
  index = 0,
  className,
  children,
}: {
  index?: number;
  className?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const prefersReduced = useReducedMotion();
  return (
    <motion.section
      initial={prefersReduced ? { opacity: 1 } : { opacity: 0, y: 12, scale: 0.988 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={
        prefersReduced
          ? { duration: 0.01 }
          : { duration: 0.42, delay: Math.min(index * 0.055, 0.32), ease: CARD_EASE }
      }
      className={cn(
        'rounded-2xl border border-[var(--interactive-border)]/75 bg-[var(--surface-elevated)]/90 shadow-xs',
        className,
      )}
    >
      {children}
    </motion.section>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  badge?: number | string | null;
}

export function UsageSegmentedControl<T extends string>({
  options,
  value,
  onChange,
  layoutId,
  size = 'md',
  ariaLabel,
  className,
}: {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
  layoutId: string;
  size?: 'sm' | 'md';
  ariaLabel?: string;
  className?: string;
}): React.ReactElement {
  const prefersReduced = useReducedMotion();

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        'inline-flex items-center rounded-xl border border-[var(--interactive-border)]/65 bg-[var(--surface-muted)]/80 p-0.5',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              'relative inline-flex items-center justify-center gap-1.5 rounded-[10px] font-medium transition-colors select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--primary-base)]',
              size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-8 px-3.5 text-[13px]',
              active ? 'text-[var(--surface-foreground)]' : 'text-[var(--surface-mutedForeground)] hover:text-[var(--surface-foreground)]',
            )}
          >
            {active ? (
              <motion.span
                layoutId={layoutId}
                transition={prefersReduced ? { duration: 0.01 } : APPLE_SPRING}
                className="yuri-segmented-selected-pill pointer-events-none absolute inset-0 rounded-[10px] bg-[var(--surface-elevated)] shadow-xs ring-1 ring-[var(--interactive-border)]/60"
              />
            ) : null}
            <span className="relative z-10 flex items-center gap-1.5">
              <span>{opt.label}</span>
              {opt.badge !== undefined && opt.badge !== null && opt.badge !== 0 ? (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--status-warning)]/18 px-1 text-[10px] font-semibold tabular-nums text-[var(--status-warning)]">
                  {opt.badge}
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export interface AnimatedBarPlotProps {
  buckets: UsageAnalyticsBucket[];
  series: UsageAnalyticsSeriesItem[];
  metric: 'cost' | 'tokens' | 'sessions' | 'turns';
  formatValue: (value: number) => string;
  emptyLabel: string;
  animationKey: string;
  height?: number;
}

export function AnimatedBarPlot({
  buckets,
  series,
  metric,
  formatValue,
  emptyLabel,
  animationKey,
  height = 172,
}: AnimatedBarPlotProps): React.ReactElement {
  const prefersReduced = useReducedMotion();
  const [hoveredBucketIdx, setHoveredBucketIdx] = React.useState<number | null>(null);
  const [hoveredSeriesKey, setHoveredSeriesKey] = React.useState<string | null>(null);
  const [soloSeriesKey, setSoloSeriesKey] = React.useState<string | null>(null);

  // Reset solo state when series list changes significantly
  React.useEffect(() => {
    if (soloSeriesKey && !series.some((s) => s.key === soloSeriesKey)) {
      setSoloSeriesKey(null);
    }
  }, [series, soloSeriesKey]);

  const activeFocusSeries = soloSeriesKey ?? hoveredSeriesKey;

  const getSegmentValue = (bucket: UsageAnalyticsBucket, seriesKey: string): number => {
    if (seriesKey === 'total') {
      if (metric === 'cost') return bucket.totalCostUsd;
      if (metric === 'tokens') return bucket.totalTokens;
      if (metric === 'sessions') return bucket.sessions;
      return bucket.turns;
    }
    const cell = bucket.breakdown?.[seriesKey];
    if (!cell) return 0;
    if (metric === 'cost') return cell.costUsd;
    if (metric === 'tokens') return cell.tokens;
    if (metric === 'sessions') return cell.sessions;
    return cell.turns;
  };

  const getBucketTotal = (bucket: UsageAnalyticsBucket): number => {
    if (soloSeriesKey) {
      return getSegmentValue(bucket, soloSeriesKey);
    }
    if (series.length <= 1 && series[0]?.key === 'total') {
      return getSegmentValue(bucket, 'total');
    }
    let sum = 0;
    for (const s of series) {
      sum += getSegmentValue(bucket, s.key);
    }
    return sum;
  };

  const maxBucketValue = React.useMemo(() => {
    let max = 0;
    for (const bucket of buckets) {
      const val = getBucketTotal(bucket);
      if (val > max) max = val;
    }
    return max;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buckets, series, metric, soloSeriesKey]);

  const handleToggleSolo = useEvent((key: string) => {
    setSoloSeriesKey((prev) => (prev === key ? null : key));
  });

  const labelStep = buckets.length > 20 ? Math.ceil(buckets.length / 7) : buckets.length > 10 ? 2 : 1;
  const hoveredBucket = hoveredBucketIdx !== null ? buckets[hoveredBucketIdx] ?? null : null;

  if (buckets.length === 0 || maxBucketValue <= 0) {
    return (
      <div
        style={{ height }}
        className="flex items-center justify-center rounded-xl border border-dashed border-[var(--interactive-border)]/70 bg-[var(--surface-subtle)]/40 text-xs text-[var(--surface-mutedForeground)]"
      >
        {emptyLabel}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="relative" onMouseLeave={() => setHoveredBucketIdx(null)}>
        {/* Subtle horizontal reference guides */}
        <div
          style={{ height }}
          className="pointer-events-none absolute inset-x-0 top-0 flex flex-col justify-between"
          aria-hidden="true"
        >
          <div className="border-t border-dashed border-[var(--interactive-border)]/45" />
          <div className="border-t border-dashed border-[var(--interactive-border)]/35" />
          <div className="border-t border-[var(--interactive-border)]/65" />
        </div>

        {/* Floating Apple-style hover popover */}
        {hoveredBucket && hoveredBucketIdx !== null ? (
          <div
            className="pointer-events-none absolute -top-2 z-20 min-w-[164px] max-w-[240px] -translate-y-full rounded-xl border border-[var(--interactive-border)] bg-[var(--surface-elevated)]/95 px-3 py-2 text-xs shadow-lg backdrop-blur-md"
            style={{
              left: `${Math.min(82, Math.max(18, ((hoveredBucketIdx + 0.5) / buckets.length) * 100))}%`,
              transform: 'translate(-50%, -100%)',
            }}
          >
            <div className="mb-1 flex items-center justify-between gap-3 border-b border-[var(--interactive-border)]/60 pb-1">
              <span className="font-semibold text-[var(--surface-foreground)]">{hoveredBucket.label}</span>
              <span className="font-mono font-semibold tabular-nums text-[var(--surface-foreground)]">
                {formatValue(getBucketTotal(hoveredBucket))}
              </span>
            </div>
            <div className="space-y-0.5">
              {series.map((s, sIdx) => {
                const segVal = getSegmentValue(hoveredBucket, s.key);
                if (segVal <= 0) return null;
                if (soloSeriesKey && soloSeriesKey !== s.key) return null;
                return (
                  <div key={s.key} className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="flex min-w-0 items-center gap-1.5 text-[var(--surface-mutedForeground)]">
                      <span
                        className="size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: getSeriesColor(sIdx, s.key) }}
                      />
                      <span className="truncate">{s.label}</span>
                    </span>
                    <span className="font-mono tabular-nums text-[var(--surface-foreground)]">
                      {formatValue(segVal)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Bars */}
        <div
          key={animationKey}
          style={{ height }}
          className="relative z-10 flex items-end gap-[3px] pt-2"
          role="img"
          aria-label={metric}
        >
          {buckets.map((bucket, idx) => {
            const total = getBucketTotal(bucket);
            const heightPct = maxBucketValue > 0 ? Math.max(total > 0 ? 3 : 0, (total / maxBucketValue) * 100) : 0;
            const isHovered = hoveredBucketIdx === idx;
            const segments = series
              .map((s, sIdx) => ({
                key: s.key,
                val: getSegmentValue(bucket, s.key),
                color: getSeriesColor(sIdx, s.key),
              }))
              .filter((seg) => seg.val > 0 && (!soloSeriesKey || soloSeriesKey === seg.key));

            return (
              <div
                key={bucket.ts}
                onMouseEnter={() => setHoveredBucketIdx(idx)}
                className={cn(
                  'group relative flex h-full flex-1 flex-col justify-end rounded-t-md px-[1px] transition-colors',
                  isHovered ? 'bg-[var(--interactive-hover)]/60' : '',
                )}
              >
                <motion.div
                  initial={prefersReduced ? { scaleY: 1, opacity: 1 } : { scaleY: 0, opacity: 0.35 }}
                  animate={{ scaleY: 1, opacity: 1 }}
                  transition={
                    prefersReduced
                      ? { duration: 0.01 }
                      : {
                          duration: 0.44,
                          delay: Math.min(idx * 0.014, 0.28),
                          ease: CARD_EASE,
                        }
                  }
                  style={{
                    height: `${heightPct}%`,
                    transformOrigin: 'bottom center',
                  }}
                  className="flex w-full flex-col-reverse overflow-hidden rounded-t-[5px]"
                >
                  {segments.map((seg) => {
                    const segPct = total > 0 ? (seg.val / total) * 100 : 0;
                    const dimmed = Boolean(activeFocusSeries && activeFocusSeries !== seg.key);
                    return (
                      <div
                        key={seg.key}
                        style={{
                          height: `${segPct}%`,
                          backgroundColor: seg.color,
                          opacity: dimmed ? 0.22 : isHovered ? 1 : 0.9,
                        }}
                        className="w-full transition-opacity duration-150"
                      />
                    );
                  })}
                </motion.div>
              </div>
            );
          })}
        </div>

        {/* X-axis labels */}
        <div className="mt-1.5 flex items-center gap-[3px] text-[10px] tabular-nums text-[var(--surface-mutedForeground)]">
          {buckets.map((bucket, idx) => {
            const show = idx === 0 || idx === buckets.length - 1 || idx % labelStep === 0;
            return (
              <div key={bucket.ts} className="flex-1 truncate text-center">
                {show ? bucket.label : ''}
              </div>
            );
          })}
        </div>
      </div>

      {/* Interactive Legend (hover dims others, click isolates series) */}
      {series.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {series.map((s, idx) => {
            const isSolo = soloSeriesKey === s.key;
            const isDimmed = Boolean(activeFocusSeries && activeFocusSeries !== s.key);
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => handleToggleSolo(s.key)}
                onMouseEnter={() => setHoveredSeriesKey(s.key)}
                onMouseLeave={() => setHoveredSeriesKey(null)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-all',
                  isSolo
                    ? 'border-[var(--primary-base)]/60 bg-[var(--interactive-selection)] text-[var(--surface-foreground)]'
                    : 'border-[var(--interactive-border)]/70 bg-[var(--surface-subtle)]/60 text-[var(--surface-mutedForeground)] hover:border-[var(--interactive-border)] hover:text-[var(--surface-foreground)]',
                  isDimmed ? 'opacity-45' : 'opacity-100',
                )}
              >
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: getSeriesColor(idx, s.key) }}
                />
                <span className="max-w-[130px] truncate">{s.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
