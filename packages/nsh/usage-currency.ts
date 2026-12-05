import { locale, signal, Storage, untracked } from 'nsh';
import type { UsageAnalyticsCurrency } from '../ui/src/types/usageAnalytics';
import { language } from './i18n';
import { localeDefaultUsageCurrency, resolveUsageDisplayCurrency } from './usage-insights-core';

const STORAGE_KEY = 'yuri.mobile.usageCurrency';

const preference = signal<UsageAnalyticsCurrency | null>(null);
let loading: Promise<void> | undefined;
let edited = false;

const activeLocale = () => language() === 'system' ? locale() : language();

export function loadUsageCurrencyPreference(): Promise<void> {
  loading ??= Storage.getItem(STORAGE_KEY).then((value) => {
    if (!edited && (value === 'USD' || value === 'CNY')) preference.set(value);
  }).catch(() => {});
  return loading;
}

/** Display currency shared by the Usage page and the Usage Tab orb. */
export function usageDisplayCurrency(): UsageAnalyticsCurrency {
  return resolveUsageDisplayCurrency(activeLocale(), preference());
}

/** Choosing the language default clears the override so the page follows language changes again. */
export function setUsageDisplayCurrency(next: UsageAnalyticsCurrency) {
  edited = true;
  const stored = next === localeDefaultUsageCurrency(untracked(activeLocale)) ? null : next;
  preference.set(stored);
  void (stored ? Storage.setItem(STORAGE_KEY, stored) : Storage.removeItem(STORAGE_KEY)).catch(() => {});
}
