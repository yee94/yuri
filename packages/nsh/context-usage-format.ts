import type { DisplayTimePreference } from '../ui/src/lib/time-format-core';
export { derivePartsLabel, deriveUserSnippet, formatAssistantTokensWithTps, formatMessagePreviewTime } from '../ui/src/components/layout/rawMessagePreview';

export const contextUsageNumber = (value: number, locale: string) => value.toLocaleString(locale);
export const contextUsageMoney = (value: number, locale: string): string => {
  const amount = Number.isFinite(value) && value > 0 ? value : 0, digits = amount > 0 && amount < .01 ? 4 : 2;
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
};
export const contextUsageDate = (ts: number | null, pref: DisplayTimePreference, locale: string): string =>
  !ts || !Number.isFinite(ts) ? '-' : new Date(ts).toLocaleString(locale, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: pref === '12h' ? true : pref === '24h' ? false : undefined });
