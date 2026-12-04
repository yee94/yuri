import type { UsageAnalyticsCurrency } from '@/types/usageAnalytics';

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

/** Design-draft series palette; light/dark values live in usage-insights.css (--s0…--s5). */
const SERIES_COLOR_COUNT = 6;

export function getSeriesColor(index: number, key?: string): string {
  if (key === '__other__') return `var(--s${SERIES_COLOR_COUNT - 1})`;
  return `var(--s${index % (SERIES_COLOR_COUNT - 1)})`;
}
