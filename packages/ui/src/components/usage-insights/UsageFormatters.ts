import type { UsageAnalyticsCurrency } from '@/types/usageAnalytics';
import {
  resolveUsageSeriesCssColor,
  type UsageSeriesColorInput,
} from '@/lib/usage/seriesColors';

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

/** Semantic series color backed by representative brand CSS vars + deterministic fallback. */
export function getSeriesColor(input: UsageSeriesColorInput): string {
  return resolveUsageSeriesCssColor(input);
}
