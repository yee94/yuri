import { accountHeadingForWindows, tagWindowsWithAccount } from '../ui/src/lib/quota/accountGroups';
import {
  isMagpieRefreshConflict,
  magpieRefreshKey,
  mergeMagpieRefreshResult,
  resolveMagpieRefreshTarget,
  type MagpieRefreshTarget,
} from '../ui/src/lib/quota/magpieRefresh';
import { orderQuotaProviders, QUOTA_PROVIDERS } from '../ui/src/lib/quota/providers';
import { getDisplayModelName } from '../ui/src/lib/quota/model-families';
import type { ProviderResult, UsageWindow } from '../ui/src/types/quota';
import { record, text, type Row } from './model';
import { createReadSWR } from './read-swr';
import { usageResultFrom } from './settings-usage-core';

export type HeaderQuotaRow = {
  key: string;
  label: string;
  subtitle?: string;
  window: UsageWindow;
  accountHeading?: string;
  refreshKey?: string;
  stale?: boolean;
  accountError?: string;
};
export type HeaderQuotaGroup = {
  id: string;
  name: string;
  logoID: string;
  sourceId?: string;
  refreshKey?: string;
  rows: HeaderQuotaRow[];
  error?: string;
  stale?: boolean;
  fetchedAt?: number;
};
export type HeaderQuotaSnapshot = {
  loading: boolean;
  groups: HeaderQuotaGroup[];
  errors: string[];
  displayMode: 'usage' | 'remaining';
  timeFormat: 'auto' | '12h' | '24h';
  loaded?: boolean;
  refreshingKeys?: readonly string[];
  itemError?: string | null;
};
const knownProviders = new Map(QUOTA_PROVIDERS.map(provider => [provider.id as string, provider.name]));
const finite = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

function windowFrom(value: unknown): UsageWindow {
  const row = record(value);
  const accountIndex = finite(row.accountIndex);
  return { usedPercent: finite(row.usedPercent), remainingPercent: finite(row.remainingPercent), windowSeconds: finite(row.windowSeconds), resetAfterSeconds: finite(row.resetAfterSeconds), resetAt: finite(row.resetAt), resetAtFormatted: text(row.resetAtFormatted) || null, resetAfterFormatted: text(row.resetAfterFormatted) || null, ...(typeof row.valueLabel === 'string' ? { valueLabel: row.valueLabel } : {}), ...(text(row.label) ? { label: text(row.label) } : {}), ...(text(row.accountName) ? { accountName: text(row.accountName) } : {}), ...(accountIndex !== null && Number.isSafeInteger(accountIndex) && accountIndex >= 0 ? { accountIndex } : {}), ...(text(row.pool) ? { pool: text(row.pool) } : {}) };
}

/** Keep only presentation fields in memory. No credentials, account payload dump, storage or logs. */
export function headerQuotaGroup(payload: unknown, selectedModels: Row = {}, now = Date.now()): HeaderQuotaGroup | null {
  const result = record(payload);
  if (!text(result.providerId) || typeof result.configured !== 'boolean' || typeof result.ok !== 'boolean') throw new Error('Invalid quota response');
  if (!result.configured) return null;
  const usage = record(result.usage), accounts = Array.isArray(usage.accounts) ? usage.accounts.map(record).slice(0, 200) : [];
  const entries: [string, UsageWindow][] = Object.entries(record(usage.windows)).slice(0, 1000).map(([key, value]) => [key, windowFrom(value)]);
  const accountRefs = accounts.map(account => ({ name: text(account.name), user: text(account.user), kind: text(account.kind), windows: record(account.windows) }));
  const rows: HeaderQuotaRow[] = tagWindowsWithAccount(entries, accountRefs).map(([key, window]) => ({ key, label: window.label || key, window }));
  const selected = selectedModels[text(result.providerId)];
  for (const [name, value] of Object.entries(record(usage.models)).slice(0, 500)) {
    if (Array.isArray(selected) && selected.length && !selected.includes(name)) continue;
    const first = Object.entries(record(record(value).windows))[0];
    if (first) { const window = windowFrom(first[1]); rows.push({ key: `model:${name}:${first[0]}`, label: window.label || first[0], subtitle: getDisplayModelName(name), window }); }
  }
  const providerId = text(result.providerId);
  const isMagpie = result.source === 'magpie' && !!text(result.sourceId);
  const hasManualRefresh = isMagpie && accounts.some(entry => entry.manualRefresh === true);
  const windows = rows.map(row => row.window);
  rows.forEach((row, index) => {
    row.accountHeading = accountHeadingForWindows(windows, index) || undefined;
    const accountIndex = row.window.accountIndex !== undefined
      ? row.window.accountIndex
      : accounts.findIndex(entry => row.window.accountName ? entry.name === row.window.accountName : accounts.length === 1);
    const account = accountIndex >= 0 ? accounts[accountIndex] : undefined;
    if (isMagpie && account?.manualRefresh === true && text(account.user)) {
      row.refreshKey = `${providerId}#${accountIndex}`;
    }
    row.stale = account?.stale === true || (row.window.resetAt !== null && row.window.resetAt <= now);
    row.accountError = text(account?.error) || undefined;
  });
  return { id: providerId, name: text(result.providerName) || providerId, logoID: text(result.upstreamProviderId) || providerId, ...(text(result.sourceId) ? { sourceId: text(result.sourceId) } : {}), ...(hasManualRefresh ? { refreshKey: providerId } : {}), rows, stale: rows.some(row => row.stale), ...(result.ok === false ? { error: text(result.error) || 'Unable to refresh quota' } : {}), fetchedAt: finite(result.fetchedAt) ?? undefined };
}

function quotaPreferences(payload: unknown): Row {
  const value = record(payload), models: Row = {};
  for (const [id, entries] of Object.entries(record(value.usageSelectedModels)).slice(0, 200)) if (Array.isArray(entries)) models[id] = entries.filter(item => typeof item === 'string').slice(0, 500);
  return {
    usageDisplayMode: value.usageDisplayMode === 'remaining' ? 'remaining' : 'usage',
    timeFormatPreference: value.timeFormatPreference === '12h' || value.timeFormatPreference === '24h' ? value.timeFormatPreference : 'auto',
    usageSelectedModels: models,
    ...(Array.isArray(value.usageDropdownProviders) ? { usageDropdownProviders: value.usageDropdownProviders.filter(item => typeof item === 'string').slice(0, 200) } : {}),
    usageProviderOrder: Array.isArray(value.usageProviderOrder) ? value.usageProviderOrder.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, 200) : [],
    magpieHiddenProviders: Array.isArray(value.magpieHiddenProviders) ? value.magpieHiddenProviders.filter(item => typeof item === 'string').slice(0, 200) : [],
  };
}

export function createHeaderQuotas(options: {
  directory: string;
  remote?: boolean;
  read: (path: string) => Promise<unknown>;
  write?: (path: string, method: string, body?: unknown) => Promise<unknown>;
  current: () => boolean;
  changed: (snapshot: HeaderQuotaSnapshot) => void;
  now?: () => number;
}) {
  let alive = true;
  const swr = createReadSWR(options.current, undefined, options.now);
  let snapshot: HeaderQuotaSnapshot = { loading: false, groups: [], errors: [], displayMode: 'usage', timeFormat: 'auto' };
  let preferences: Row = {};
  const rawMagpie = new Map<string, ProviderResult>();
  const refreshingMagpie = new Map<string, { targetKey: string; flight: Promise<boolean> }>();
  const publish = (value: HeaderQuotaSnapshot) => { snapshot = value; options.changed(value); };
  const refreshingKeys = () => [...refreshingMagpie.keys()];
  const activeTargetKeys = () => [...refreshingMagpie.values()].map(entry => entry.targetKey);
  const resolveOpaqueTarget = (refreshKey: string): MagpieRefreshTarget | null => {
    const hash = refreshKey.lastIndexOf('#');
    if (hash > 0) {
      const providerId = refreshKey.slice(0, hash);
      const index = Number(refreshKey.slice(hash + 1));
      const raw = rawMagpie.get(providerId);
      const account = raw && Number.isSafeInteger(index) && index >= 0 ? raw.usage?.accounts?.[index] : undefined;
      return raw && account ? resolveMagpieRefreshTarget(raw, account) : null;
    }
    const raw = rawMagpie.get(refreshKey);
    return raw ? resolveMagpieRefreshTarget(raw) : null;
  };
  function refresh(force = false) {
    if (!alive || !options.current()) return Promise.resolve();
    return swr.load(async current => {
      const valid = () => current() && alive && options.current();
      publish({ ...snapshot, loading: true });
      const [settings, configured, magpie] = await Promise.allSettled([
        options.read('/api/config/settings'),
        // Remote project hosts expose configured providers through individual quota results.
        options.remote ? undefined : options.read('/api/quota/providers'),
        options.read(`/api/quota/magpie?directory=${encodeURIComponent(options.directory)}${force && !options.remote ? '&refresh=1' : ''}`),
      ]);
      if (!valid()) return false;
      const errors: string[] = [];
      if (settings.status === 'fulfilled') preferences = quotaPreferences(settings.value);
      else errors.push(errorText(settings.reason));
      const dropdown = Array.isArray(preferences.usageDropdownProviders) ? preferences.usageDropdownProviders.filter(value => typeof value === 'string') : [...knownProviders.keys()];
      const hidden = Array.isArray(preferences.magpieHiddenProviders) ? preferences.magpieHiddenProviders : [];
      const next = new Map(snapshot.groups.map(group => [group.id, group]));
      let ids: string[] = [];
      if (options.remote) {
        if (settings.status === 'fulfilled') ids = [...knownProviders.keys()].filter(id => dropdown.includes(id)).slice(0, 32);
        else for (const [id, group] of next) if (!group.sourceId) next.set(id, { ...group, stale: true });
      } else if (configured.status === 'fulfilled' && Array.isArray(record(configured.value).providers)) {
        const configuredIDs = record(configured.value).providers as unknown[];
        ids = [...knownProviders.keys()].filter(id => configuredIDs.includes(id) && dropdown.includes(id)).slice(0, 32);
        for (const [id, group] of next) if (!group.sourceId && !ids.includes(id)) next.delete(id);
      } else {
        const error = configured.status === 'rejected' ? errorText(configured.reason) : 'Invalid quota providers';
        errors.push(error);
        for (const [id, group] of next) if (!group.sourceId) next.set(id, { ...group, stale: true, error });
      }
      // Bounded four-wide provider reads; dynamic Magpie providers use one Host aggregate.
      for (let start = 0; start < ids.length; start += 4) {
        const batch = ids.slice(start, start + 4);
        const results = await Promise.allSettled(batch.map(id => options.read(`/api/quota/${encodeURIComponent(id)}`)));
        if (!valid()) return false;
        results.forEach((result, index) => {
          const id = batch[index];
          try {
            if (result.status === 'rejected') throw result.reason;
            if (record(result.value).providerId !== id) throw new Error('Invalid quota provider identity');
            if (record(result.value).ok === false && record(result.value).configured === false && text(record(result.value).error)) throw new Error(text(record(result.value).error));
            const group = headerQuotaGroup(result.value, record(preferences.usageSelectedModels), options.now?.());
            if (group?.error && !group.rows.length) throw new Error(group.error);
            if (group) next.set(id, group); else next.delete(id);
          } catch (cause) {
            const previous = next.get(id);
            if (previous) next.set(id, { ...previous, stale: true, error: errorText(cause) });
            else errors.push(errorText(cause));
          }
        });
      }
      if (magpie.status === 'fulfilled' && Array.isArray(record(magpie.value).sources)) {
        const body = record(magpie.value), reported = new Set<string>();
        let incomplete = body.incomplete === true;
        if (incomplete) errors.push('Magpie discovery is incomplete');
        if ((body.sources as unknown[]).length > 32) { incomplete = true; errors.push('Quota source limit exceeded'); }
        for (const raw of (body.sources as unknown[]).slice(0, 32)) {
          const source = record(raw), sourceId = text(source.id);
          if (!sourceId || !Array.isArray(source.results)) { incomplete = true; errors.push('Invalid Magpie quota source'); continue; }
          reported.add(sourceId);
          const failed = !!source.error && source.clearPrevious !== true && source.results.length === 0;
          const staged: HeaderQuotaGroup[] = [], sourceErrors: string[] = [];
          if (source.results.length > 200) sourceErrors.push('Quota provider limit exceeded');
          for (const result of source.results.slice(0, 200)) {
            try {
              const item = record(result);
              if (item.source !== 'magpie' || item.sourceId !== sourceId || !text(item.providerId).startsWith(`magpie:${sourceId}:`)) throw new Error('Invalid Magpie quota identity');
              if (hidden.includes(item.providerId)) continue;
              const group = headerQuotaGroup(item, record(preferences.usageSelectedModels), options.now?.());
              if (group) {
                staged.push(group);
                try { rawMagpie.set(group.id, usageResultFrom(item)); } catch {}
              }
            } catch (cause) { sourceErrors.push(errorText(cause)); }
          }
          for (const [id, group] of next) if (group.sourceId === sourceId) {
            if (failed || sourceErrors.length) next.set(id, { ...group, error: text(source.error) || sourceErrors[0], stale: true });
            else { next.delete(id); rawMagpie.delete(id); }
          }
          if (text(source.error)) errors.push(text(source.error));
          errors.push(...sourceErrors);
          for (const group of staged) next.set(group.id, group);
        }
        for (const [id, group] of next) if (group.sourceId && !reported.has(group.sourceId)) {
          if (incomplete) next.set(id, { ...group, stale: true, error: 'Magpie discovery is incomplete' });
          else { next.delete(id); rawMagpie.delete(id); }
        }
      } else {
        errors.push(magpie.status === 'rejected' ? errorText(magpie.reason) : 'Invalid Magpie quota response');
        for (const [id, group] of next) if (group.sourceId) next.set(id, { ...group, stale: true });
      }
      for (const [id, group] of next) if (hidden.includes(id) || (options.remote && !group.sourceId && !dropdown.includes(id))) next.delete(id);
      if (!valid()) return false;
      const builtIn = QUOTA_PROVIDERS.flatMap(({ id, name }) => {
        const group = next.get(id);
        return group && dropdown.includes(id) ? [{ ...group, name }] : [];
      });
      const magpieGroups = [...next.values()].filter(group => group.sourceId);
      const order = Array.isArray(preferences.usageProviderOrder) ? preferences.usageProviderOrder : [];
      const groups = orderQuotaProviders([...builtIn, ...magpieGroups], order);
      publish({
        loading: false,
        loaded: true,
        groups,
        errors,
        displayMode: preferences.usageDisplayMode === 'remaining' ? 'remaining' : 'usage',
        timeFormat: preferences.timeFormatPreference === '12h' || preferences.timeFormatPreference === '24h' ? preferences.timeFormatPreference : 'auto',
        ...(refreshingMagpie.size ? { refreshingKeys: refreshingKeys() } : {}),
        itemError: null,
      });
      return errors.length === 0 && !groups.some(group => group.error || group.rows.some(row => row.accountError));
    }, force);
  }
  function refreshMagpieItem(refreshKey: string): Promise<boolean> {
    if (!alive || !options.current() || !options.write) return Promise.resolve(false);
    const target = resolveOpaqueTarget(refreshKey);
    if (!target) return Promise.resolve(false);
    const existing = refreshingMagpie.get(refreshKey);
    if (existing) return existing.flight;
    if (isMagpieRefreshConflict(activeTargetKeys(), target)) return Promise.resolve(false);
    const targetKey = magpieRefreshKey(target);

    let flight!: Promise<boolean>;
    flight = (async (): Promise<boolean> => {
      try {
        const response = await options.write!(
          `/api/quota/magpie/refresh?directory=${encodeURIComponent(options.directory)}`,
          'POST',
          { sourceId: target.sourceId, provider: target.provider, ...(target.user ? { user: target.user } : {}) },
        );
        if (!alive || !options.current()) return false;
        const body = record(response);
        if (text(body.sourceId) !== target.sourceId) throw new Error('Invalid Magpie quota refresh response');
        if (body.result !== null && body.result !== undefined) {
          const parsed = usageResultFrom(body.result);
          if (parsed.source !== 'magpie' || parsed.sourceId !== target.sourceId || !parsed.providerId.startsWith(`magpie:${target.sourceId}:`)) {
            throw new Error('Invalid Magpie quota refresh response');
          }
          const mergedList = mergeMagpieRefreshResult([...rawMagpie.values()], parsed, target);
          const merged = mergedList.find(item => item.providerId === parsed.providerId) ?? parsed;
          rawMagpie.set(merged.providerId, merged);
          const updatedGroup = headerQuotaGroup(merged, record(preferences.usageSelectedModels), options.now?.());
          if (updatedGroup) {
            const exists = snapshot.groups.some(group => group.id === updatedGroup.id);
            const nextGroups = exists
              ? snapshot.groups.map(group => group.id === updatedGroup.id ? updatedGroup : group)
              : orderQuotaProviders(
                  [...snapshot.groups, updatedGroup],
                  Array.isArray(preferences.usageProviderOrder) ? preferences.usageProviderOrder : [],
                );
            publish({ ...snapshot, groups: nextGroups, itemError: null, refreshingKeys: refreshingKeys() });
          }
        }
        return true;
      } catch (cause) {
        if (alive && options.current()) {
          publish({ ...snapshot, itemError: errorText(cause), refreshingKeys: refreshingKeys() });
        }
        return false;
      } finally {
        if (refreshingMagpie.get(refreshKey)?.flight === flight) refreshingMagpie.delete(refreshKey);
        if (alive && options.current()) {
          publish({ ...snapshot, refreshingKeys: refreshingKeys() });
        }
      }
    })();

    refreshingMagpie.set(refreshKey, { targetKey, flight });
    publish({ ...snapshot, itemError: null, refreshingKeys: refreshingKeys() });
    return flight;
  }
  return {
    refresh,
    refreshMagpieItem,
    dispose() {
      alive = false;
      swr.suspend();
      preferences = {};
      rawMagpie.clear();
      refreshingMagpie.clear();
      snapshot = { loading: false, groups: [], errors: [], displayMode: 'usage', timeFormat: 'auto' };
    },
  };
}

export function headerQuotaValue(row: HeaderQuotaRow, mode: 'usage' | 'remaining') {
  const value = mode === 'remaining' ? row.window.remainingPercent : row.window.usedPercent;
  return row.window.valueLabel ?? (value === null ? '—' : `${Math.round(value)}%`);
}

export function headerQuotaReset(window: UsageWindow, timeFormat: 'auto' | '12h' | '24h', now = Date.now(), locale?: string, formatCountdown?: (count: number, unit: 'minute' | 'hour') => string) {
  const fallback = window.resetAfterFormatted || window.resetAtFormatted || '';
  if (!window.resetAt) return fallback;
  const date = new Date(window.resetAt);
  if (!Number.isFinite(date.getTime())) return fallback;
  try {
    const today = new Date(now);
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const sameDay = date.toDateString() === today.toDateString();
    const minutes = Math.max(1, Math.round((window.resetAt - now) / 60_000));
    const clock = { hour: 'numeric', minute: '2-digit', ...(timeFormat === 'auto' ? {} : { hour12: timeFormat === '12h' }) } as const;
    if (window.resetAt > now) {
      const relative = typeof Intl.RelativeTimeFormat === 'function' ? new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }) : undefined;
      if ((relative || formatCountdown) && (minutes < 60 || sameDay)) {
        const unit = minutes < 60 ? 'minute' : 'hour';
        const count = unit === 'minute' ? minutes : Math.round(minutes / 60);
        return relative?.format(count, unit) ?? formatCountdown?.(count, unit) ?? fallback;
      }
      if (relative && date.toDateString() === tomorrow.toDateString()) {
        return `${relative.format(1, 'day')} ${new Intl.DateTimeFormat(locale, clock).format(date)}`;
      }
    }
    const dayStart = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
    const days = Math.round((dayStart(date) - dayStart(today)) / 86_400_000);
    const calendar: Intl.DateTimeFormatOptions = days <= 0 ? {} : days <= 6 - ((today.getDay() + 6) % 7)
      ? { weekday: 'short' } : { month: 'short', day: 'numeric' };
    return new Intl.DateTimeFormat(locale, { ...calendar, ...clock }).format(date);
  } catch { return fallback; }
}
