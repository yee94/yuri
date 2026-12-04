import type { UsageAnalyticsCurrency } from '@/types/usageAnalytics';

export const APPLE_SPRING = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 34,
  mass: 0.75,
};

export const CARD_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

const USD_TO_CNY_RATE = 7.25;

export function convertCurrency(usd: number, currency: UsageAnalyticsCurrency): number {
  const safe = Number.isFinite(usd) ? usd : 0;
  return currency === 'CNY' ? safe * USD_TO_CNY_RATE : safe;
}

export function formatCurrencyAmount(usd: number, currency: UsageAnalyticsCurrency): string {
  const value = convertCurrency(usd, currency);
  const symbol = currency === 'CNY' ? '¥' : '$';
  if (value === 0) return `${symbol}0.00`;
  if (value >= 1000) return `${symbol}${value.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  if (value >= 100) return `${symbol}${value.toFixed(1)}`;
  if (value >= 0.01) return `${symbol}${value.toFixed(2)}`;
  return `${symbol}${value.toFixed(4)}`;
}

export function formatCompactNumber(value: number): string {
  const n = Number.isFinite(value) ? value : 0;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return Math.round(n).toLocaleString();
}

export function formatPercentShare(share: number): string {
  const pct = Math.max(0, Math.min(100, (Number.isFinite(share) ? share : 0) * 100));
  if (pct === 0) return '0%';
  if (pct < 1) return '<1%';
  return `${Math.round(pct)}%`;
}

export function formatDeltaPercent(delta: number | null | undefined): string | null {
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return null;
  if (delta === 0) return '0%';
  const rounded = Math.abs(delta) >= 100 ? Math.round(delta) : Number(delta.toFixed(1));
  return `${rounded > 0 ? '+' : ''}${rounded}%`;
}

/**
 * Semantic theme-derived data-viz palette (zero hardcoded hex colors).
 * Uses Yuri's active theme CSS variables with clean color-mix tints.
 */
export const USAGE_SERIES_COLORS = [
  'var(--primary-base)',
  'var(--status-info)',
  'var(--status-success)',
  'var(--status-warning)',
  'color-mix(in srgb, var(--primary-base) 58%, var(--status-error))',
  'color-mix(in srgb, var(--surface-mutedForeground) 70%, transparent)',
] as const;

export function getSeriesColor(index: number, key?: string): string {
  if (key === '__other__') {
    return USAGE_SERIES_COLORS[USAGE_SERIES_COLORS.length - 1];
  }
  return USAGE_SERIES_COLORS[index % (USAGE_SERIES_COLORS.length - 1)];
}

export function getHeatmapCellColor(level: 0 | 1 | 2 | 3 | 4): string {
  switch (level) {
    case 0:
      return 'color-mix(in srgb, var(--surface-foreground) 7%, transparent)';
    case 1:
      return 'color-mix(in srgb, var(--primary-base) 26%, var(--surface-elevated))';
    case 2:
      return 'color-mix(in srgb, var(--primary-base) 48%, var(--surface-elevated))';
    case 3:
      return 'color-mix(in srgb, var(--primary-base) 74%, var(--surface-elevated))';
    case 4:
      return 'var(--primary-base)';
  }
}
