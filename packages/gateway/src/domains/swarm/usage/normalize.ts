import { normalizeModelId, normalizeProviderId } from '../../ops/usage-analytics.ts';
import type { BucketKeyFields, NormalizedTokenParts, RawTokenParts, TokenAccountingMode } from './types.ts';

export const HOUR_MS = 3600 * 1000;
export const DAY_MS = 24 * HOUR_MS;
export const MICROS_PER_UNIT = 1_000_000;

export const DEFAULT_PRICE_VERSION = 'v1';
export const DEFAULT_EXCHANGE_RATE_VERSION = 'fx-v1';

export const DEFAULT_EXCHANGE_RATES: Readonly<Record<string, number>> = {
  USD: 1,
  CNY: 1 / 7.25,
  EUR: 1.08,
  GBP: 1.27,
  JPY: 1 / 150,
};

export const nonNegInt = (value: unknown): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : 0;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

export const round4 = (value: number): number => Number(value.toFixed(4));

export const microsToUsd = (costMicros: number, currency = 'USD', rates: Readonly<Record<string, number>> = DEFAULT_EXCHANGE_RATES): number => {
  const rate = rates[currency.toUpperCase()] ?? 1;
  return (costMicros / MICROS_PER_UNIT) * rate;
};

export const usdToMicros = (costUsd: number): number => {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  return Math.round(costUsd * MICROS_PER_UNIT);
};

export function normalizeCostMicros(input: { costMicros?: number; costUsd?: number }): number {
  if (typeof input.costMicros === 'number' && Number.isFinite(input.costMicros)) {
    return Math.max(0, Math.round(input.costMicros));
  }
  if (typeof input.costUsd === 'number' && Number.isFinite(input.costUsd)) {
    return usdToMicros(input.costUsd);
  }
  return 0;
}

/**
 * 根据提供方的包含关系规范化 Token，确保互斥且不重复相加：
 * - separate / anthropic：input、output、reasoning、cacheRead、cacheWrite 彼此独立。
 * - openai：prompt(input) 包含 cacheRead，completion(output) 包含 reasoning。
 * - gemini：output 可能包含 reasoning，input 默认独立（如显式传 cacheReadIncludedInInput 则同样扣减）。
 */
export function normalizeTokenParts(
  raw: RawTokenParts | undefined,
  options?: {
    accounting?: TokenAccountingMode;
    reasoningIncludedInOutput?: boolean;
    cacheReadIncludedInInput?: boolean;
  },
): NormalizedTokenParts {
  const rawInput = nonNegInt(raw?.input);
  const rawOutput = nonNegInt(raw?.output);
  const reasoning = nonNegInt(raw?.reasoning);
  const cacheRead = nonNegInt(raw?.cacheRead);
  const cacheWrite = nonNegInt(raw?.cacheWrite);

  const mode = options?.accounting ?? 'separate';
  const reasoningIncluded = options?.reasoningIncludedInOutput ?? (mode === 'openai' || mode === 'gemini');
  const cacheReadIncluded = options?.cacheReadIncludedInInput ?? mode === 'openai';

  const input = cacheReadIncluded ? Math.max(0, rawInput - cacheRead) : rawInput;
  const output = reasoningIncluded ? Math.max(0, rawOutput - reasoning) : rawOutput;

  return { input, output, reasoning, cacheRead, cacheWrite };
}

export function normalizeDimensions(input: { provider?: string; model?: string; projectId?: string; agent?: string; purpose?: string; currency?: string; priceVersion?: string }) {
  const rawProvider = String(input.provider ?? '').trim();
  const rawModel = String(input.model ?? '').trim();
  return {
    provider: normalizeProviderId(rawProvider, rawModel),
    model: normalizeModelId(rawModel),
    projectId: String(input.projectId ?? '').trim(),
    agent: String(input.agent ?? '').trim() || 'default',
    purpose: String(input.purpose ?? '').trim() || 'chat',
    currency: String(input.currency ?? '').trim().toUpperCase() || 'USD',
    priceVersion: String(input.priceVersion ?? '').trim() || DEFAULT_PRICE_VERSION,
  };
}

/**
 * 按账号时区计算 UTC 拆桶区间 [intervalStartUtc, intervalEndUtc)。
 * - 整点时区（tzOffsetMinutes % 60 === 0）：标准 UTC 整小时桶 [utcHour, utcHour + 1h)。
 * - 非整点时区（如 UTC+5:30 -> -330，UTC+5:45 -> -345）：在 UTC 小时内按本地整点/跨日边界拆分，
 *   保证任意桶永不横跨账号本地小时或本地日界，跨日统计严格按账号时区落盘。
 */
export function computeUtcInterval(ts: number, tzOffsetMinutes: number): { intervalStartUtc: number; intervalEndUtc: number } {
  const safeTs = Number.isFinite(ts) ? Math.floor(ts) : 0;
  const utcHour = Math.floor(safeTs / HOUR_MS) * HOUR_MS;
  const tzMod = ((Math.round(tzOffsetMinutes) % 60) + 60) % 60;
  if (tzMod === 0) {
    return { intervalStartUtc: utcHour, intervalEndUtc: utcHour + HOUR_MS };
  }
  // 本地分钟 = (utc分钟 - tzOffsetMinutes) mod 60；本地整点出现在 utcMinute === tzMod
  const split = utcHour + tzMod * 60_000;
  if (safeTs < split) {
    return { intervalStartUtc: utcHour, intervalEndUtc: split };
  }
  return { intervalStartUtc: split, intervalEndUtc: utcHour + HOUR_MS };
}

export function formatBucketKey(fields: BucketKeyFields): string {
  return [
    fields.ledgerId,
    String(fields.intervalStartUtc),
    String(fields.intervalEndUtc),
    fields.projectId,
    fields.provider,
    fields.model,
    fields.agent,
    fields.purpose,
    fields.currency,
    fields.priceVersion,
  ]
    .map((part) => encodeURIComponent(part))
    .join('|');
}

export function formatTimezoneLabel(tzOffsetMinutes: number, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const total = -Math.round(tzOffsetMinutes);
  const sign = total >= 0 ? '+' : '-';
  const abs = Math.abs(total);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `UTC${sign}${hh}:${mm}`;
}

export function localDayStartUtc(ts: number, tzOffsetMinutes: number): number {
  const shifted = new Date(ts - tzOffsetMinutes * 60_000);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) + tzOffsetMinutes * 60_000;
}

export function localDayKey(ts: number, tzOffsetMinutes: number): string {
  return new Date(ts - tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
}
