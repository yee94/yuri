import { accountHeadingForWindows, tagWindowsWithAccount } from '../ui/src/lib/quota/accountGroups';
import { isMagpieRefreshConflict, magpieRefreshKey, mergeMagpieRefreshResult, resolveMagpieRefreshTarget, type MagpieRefreshTarget } from '../ui/src/lib/quota/magpieRefresh';
import { orderQuotaProviders, QUOTA_PROVIDERS } from '../ui/src/lib/quota/providers';
import { getDisplayModelName } from '../ui/src/lib/quota/model-families';
import type { ProviderResult, UsageWindow } from '../ui/src/types/quota';
import { record, text, type Row } from './model';
import { createReadSWR } from './read-swr';
import { usageResultFrom } from './settings-usage-core';
import type { SharedQuotaCache, UsageQuotaPreferences, UsageQuotaSnapshot } from './usage-insights-cache';

export type HeaderQuotaRow = { key: string; label: string; subtitle?: string; window: UsageWindow; accountHeading?: string; refreshKey?: string; stale?: boolean; accountError?: string };
export type HeaderQuotaGroup = { id: string; name: string; logoID: string; sourceId?: string; refreshKey?: string; rows: HeaderQuotaRow[]; error?: string; stale?: boolean; fetchedAt?: number };
export type HeaderQuotaSnapshot = { loading: boolean; groups: HeaderQuotaGroup[]; errors: string[]; displayMode: 'usage' | 'remaining'; timeFormat: 'auto' | '12h' | '24h'; loaded?: boolean; refreshingKeys?: readonly string[]; itemError?: string | null };

const knownProviders = new Map(QUOTA_PROVIDERS.map(p => [p.id as string, p.name]));
const finite = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const errMsg = (c: unknown) => c instanceof Error ? c.message : String(c);
const strList = (v: unknown, limit = 200, nonEmpty = false) => Array.isArray(v) ? v.filter((i): i is string => typeof i === 'string' && (!nonEmpty || i.length > 0)).slice(0, limit) : undefined;
const emptySnapshot = (): HeaderQuotaSnapshot => ({ loading: false, groups: [], errors: [], displayMode: 'usage', timeFormat: 'auto' });
const isValidMagpieResult = (item: Row | ProviderResult, sourceId: string) => item.source === 'magpie' && item.sourceId === sourceId && text(item.providerId).startsWith(`magpie:${sourceId}:`);
const markStale = (map: Map<string, HeaderQuotaGroup>, pred: (g: HeaderQuotaGroup) => boolean, error?: string) => { for (const [id, g] of map) if (pred(g)) map.set(id, { ...g, stale: true, ...(error !== undefined ? { error } : {}) }); };

function windowFrom(value: unknown): UsageWindow {
  const r = record(value), ai = finite(r.accountIndex);
  return {
    usedPercent: finite(r.usedPercent), remainingPercent: finite(r.remainingPercent), windowSeconds: finite(r.windowSeconds),
    resetAfterSeconds: finite(r.resetAfterSeconds), resetAt: finite(r.resetAt), resetAtFormatted: text(r.resetAtFormatted) || null, resetAfterFormatted: text(r.resetAfterFormatted) || null,
    ...(typeof r.valueLabel === 'string' ? { valueLabel: r.valueLabel } : {}), ...(text(r.label) ? { label: text(r.label) } : {}),
    ...(text(r.accountName) ? { accountName: text(r.accountName) } : {}), ...(ai !== null && Number.isSafeInteger(ai) && ai >= 0 ? { accountIndex: ai } : {}), ...(text(r.pool) ? { pool: text(r.pool) } : {}),
  };
}

/** Keep only presentation fields in memory. No credentials, account payload dump, storage or logs. */
export function headerQuotaGroup(payload: unknown, selectedModels: Row = {}, now = Date.now()): HeaderQuotaGroup | null {
  const result = record(payload), providerId = text(result.providerId);
  if (!providerId || typeof result.configured !== 'boolean' || typeof result.ok !== 'boolean') throw new Error('Invalid quota response');
  if (!result.configured) return null;
  const usage = record(result.usage), accounts = Array.isArray(usage.accounts) ? usage.accounts.map(record).slice(0, 200) : [];
  const entries: [string, UsageWindow][] = Object.entries(record(usage.windows)).slice(0, 1000).map(([k, v]) => [k, windowFrom(v)]);
  const rows: HeaderQuotaRow[] = tagWindowsWithAccount(entries, accounts.map(a => ({ name: text(a.name), user: text(a.user), kind: text(a.kind), windows: record(a.windows) }))).map(([key, window]) => ({ key, label: window.label || key, window }));
  const selected = selectedModels[providerId];
  for (const [name, v] of Object.entries(record(usage.models)).slice(0, 500)) {
    if (Array.isArray(selected) && selected.length && !selected.includes(name)) continue;
    const first = Object.entries(record(record(v).windows))[0];
    if (first) { const window = windowFrom(first[1]); rows.push({ key: `model:${name}:${first[0]}`, label: window.label || first[0], subtitle: getDisplayModelName(name), window }); }
  }
  const sourceId = text(result.sourceId), isMagpie = result.source === 'magpie' && !!sourceId, windows = rows.map(r => r.window);
  rows.forEach((row, i) => {
    row.accountHeading = accountHeadingForWindows(windows, i) || undefined;
    const ai = row.window.accountIndex ?? accounts.findIndex(e => row.window.accountName ? e.name === row.window.accountName : accounts.length === 1), acc = ai >= 0 ? accounts[ai] : undefined;
    if (isMagpie && acc?.manualRefresh === true && text(acc.user)) row.refreshKey = `${providerId}#${ai}`;
    row.stale = acc?.stale === true || (row.window.resetAt !== null && row.window.resetAt <= now);
    row.accountError = text(acc?.error) || undefined;
  });
  return { id: providerId, name: text(result.providerName) || providerId, logoID: text(result.upstreamProviderId) || providerId, rows, stale: rows.some(r => r.stale), ...(sourceId ? { sourceId } : {}), ...(isMagpie && accounts.some(e => e.manualRefresh === true) ? { refreshKey: providerId } : {}), ...(result.ok === false ? { error: text(result.error) || 'Unable to refresh quota' } : {}), fetchedAt: finite(result.fetchedAt) ?? undefined };
}

function quotaPreferences(payload: unknown): Row {
  const v = record(payload), models: Row = {}, dropdown = strList(v.usageDropdownProviders);
  for (const [id, entries] of Object.entries(record(v.usageSelectedModels)).slice(0, 200)) { const list = strList(entries, 500); if (list) models[id] = list; }
  return { usageDisplayMode: v.usageDisplayMode === 'remaining' ? 'remaining' : 'usage', timeFormatPreference: v.timeFormatPreference === '12h' || v.timeFormatPreference === '24h' ? v.timeFormatPreference : 'auto', usageSelectedModels: models, ...(dropdown ? { usageDropdownProviders: dropdown } : {}), usageProviderOrder: strList(v.usageProviderOrder, 200, true) ?? [], magpieHiddenProviders: strList(v.magpieHiddenProviders) ?? [] };
}

function toSharedPreferences(prefs: Row): UsageQuotaPreferences {
  const models: Record<string, string[]> = {};
  for (const [id, entries] of Object.entries(record(prefs.usageSelectedModels)).slice(0, 200)) {
    const list = strList(entries, 500);
    if (list) models[id] = list;
  }
  const dropdown = strList(prefs.usageDropdownProviders);
  return {
    usageDisplayMode: prefs.usageDisplayMode === 'remaining' ? 'remaining' : 'usage',
    timeFormatPreference: prefs.timeFormatPreference === '12h' || prefs.timeFormatPreference === '24h' ? prefs.timeFormatPreference : 'auto',
    usageSelectedModels: models,
    ...(dropdown ? { usageDropdownProviders: dropdown } : {}),
    usageProviderOrder: strList(prefs.usageProviderOrder, 200, true) ?? [],
    magpieHiddenProviders: strList(prefs.magpieHiddenProviders) ?? [],
  };
}

export function createHeaderQuotas(options: { directory: string; remote?: boolean; read: (path: string) => Promise<unknown>; write?: (path: string, method: string, body?: unknown) => Promise<unknown>; current: () => boolean; changed: (snapshot: HeaderQuotaSnapshot) => void; now?: () => number; cache?: SharedQuotaCache; staleTime?: number }) {
  let alive = true, snapshot = emptySnapshot(), preferences: Row = {}, writingCache = false;
  const nowFn = () => (options.now ? options.now() : Date.now()), staleTime = options.staleTime ?? 10_000;
  const swr = createReadSWR(options.current, staleTime, nowFn), rawMagpie = new Map<string, ProviderResult>(), refreshingMagpie = new Map<string, { targetKey: string; flight: Promise<boolean> }>();
  const publish = (value: HeaderQuotaSnapshot) => { snapshot = value; options.changed(value); }, refreshingKeys = () => [...refreshingMagpie.keys()];
  const orderGroups = (groups: HeaderQuotaGroup[]) => orderQuotaProviders(groups, Array.isArray(preferences.usageProviderOrder) ? preferences.usageProviderOrder : []);
  const resolveOpaqueTarget = (refreshKey: string): MagpieRefreshTarget | null => {
    const hash = refreshKey.lastIndexOf('#');
    if (hash <= 0) { const raw = rawMagpie.get(refreshKey); return raw ? resolveMagpieRefreshTarget(raw) : null; }
    const raw = rawMagpie.get(refreshKey.slice(0, hash)), i = Number(refreshKey.slice(hash + 1)), acc = raw && Number.isSafeInteger(i) && i >= 0 ? raw.usage?.accounts?.[i] : undefined;
    return raw && acc ? resolveMagpieRefreshTarget(raw, acc) : null;
  };

  function applySharedSnapshot(cached: UsageQuotaSnapshot) {
    if (cached.preferences) preferences = quotaPreferences({ ...preferences, ...cached.preferences });
    const dropdown = Array.isArray(preferences.usageDropdownProviders) ? preferences.usageDropdownProviders.filter(v => typeof v === 'string') : [...knownProviders.keys()];
    const hidden = Array.isArray(preferences.magpieHiddenProviders) ? preferences.magpieHiddenProviders : [];
    const selectedModels = record(preferences.usageSelectedModels), nextBuiltins = new Map<string, HeaderQuotaGroup>(), nextMagpie: HeaderQuotaGroup[] = [];
    rawMagpie.clear();
    for (const item of cached.results) {
      if (hidden.includes(item.providerId)) continue;
      if (item.source === 'magpie' && item.sourceId) {
        try {
          const group = headerQuotaGroup(item, selectedModels, nowFn());
          if (group) { nextMagpie.push(group); rawMagpie.set(group.id, item); }
        } catch {}
      } else if (dropdown.includes(item.providerId)) {
        try {
          const group = headerQuotaGroup(item, selectedModels, nowFn());
          if (group) nextBuiltins.set(item.providerId, group);
        } catch {}
      }
    }
    const groups = orderGroups([
      ...QUOTA_PROVIDERS.flatMap(({ id, name }) => { const g = nextBuiltins.get(id); return g ? [{ ...g, name }] : []; }),
      ...nextMagpie,
    ]);
    publish({
      ...snapshot, loaded: true, groups,
      displayMode: preferences.usageDisplayMode === 'remaining' ? 'remaining' : 'usage',
      timeFormat: preferences.timeFormatPreference === '12h' || preferences.timeFormatPreference === '24h' ? preferences.timeFormatPreference : 'auto',
      ...(refreshingMagpie.size ? { refreshingKeys: refreshingKeys() } : {}),
    });
  }

  let unsubscribeCache: (() => void) | undefined;
  if (options.cache) {
    const seeded = options.cache.read();
    if (seeded && (seeded.results.length > 0 || seeded.preferences) && options.current()) applySharedSnapshot(seeded);
    unsubscribeCache = options.cache.subscribe(next => {
      if (!alive || !options.current() || writingCache) return;
      if (next.results.length > 0 || next.preferences) applySharedSnapshot(next);
    });
    if (!snapshot.loaded && options.cache.load) {
      void options.cache.load().then(() => {
        if (!alive || !options.current() || snapshot.loaded) return;
        const loaded = options.cache?.read();
        if (loaded && (loaded.results.length > 0 || loaded.preferences)) applySharedSnapshot(loaded);
      });
    }
  }

  const refresh = (force = false) => {
    if (!alive || !options.current()) return Promise.resolve();
    if (!force && options.cache?.isFresh(staleTime, nowFn())) {
      const latest = options.cache.read();
      if (latest && (latest.results.length > 0 || latest.preferences)) applySharedSnapshot(latest);
      return Promise.resolve();
    }
    return swr.load(async current => {
      const valid = () => current() && alive && options.current();
      publish({ ...snapshot, loading: true });
      // Remote project hosts expose configured providers through individual quota results.
      const [settings, configured, magpie] = await Promise.allSettled([options.read('/api/config/settings'), options.remote ? undefined : options.read('/api/quota/providers'), options.read(`/api/quota/magpie?directory=${encodeURIComponent(options.directory)}${force && !options.remote ? '&refresh=1' : ''}`)]);
      if (!valid()) return false;
      const errors: string[] = [];
      if (settings.status === 'fulfilled') preferences = quotaPreferences(settings.value); else errors.push(errMsg(settings.reason));
      const dropdown = Array.isArray(preferences.usageDropdownProviders) ? preferences.usageDropdownProviders.filter(v => typeof v === 'string') : [...knownProviders.keys()];
      const hidden = Array.isArray(preferences.magpieHiddenProviders) ? preferences.magpieHiddenProviders : [], next = new Map(snapshot.groups.map(g => [g.id, g]));
      let ids: string[] = [], removeBuiltinIds: string[] = [];
      if (options.remote) {
        if (settings.status === 'fulfilled') ids = [...knownProviders.keys()].filter(id => dropdown.includes(id)).slice(0, 32);
        else markStale(next, g => !g.sourceId);
      } else if (configured.status === 'fulfilled' && Array.isArray(record(configured.value).providers)) {
        const cfg = record(configured.value).providers as unknown[];
        ids = [...knownProviders.keys()].filter(id => cfg.includes(id) && dropdown.includes(id)).slice(0, 32);
        removeBuiltinIds = [...knownProviders.keys()].filter(id => !cfg.includes(id));
        for (const [id, g] of next) if (!g.sourceId && !ids.includes(id)) next.delete(id);
      } else {
        const err = configured.status === 'rejected' ? errMsg(configured.reason) : 'Invalid quota providers'; errors.push(err);
        markStale(next, g => !g.sourceId, err);
      }
      const fetchedBuiltins: ProviderResult[] = [];
      // Bounded four-wide provider reads; dynamic Magpie providers use one Host aggregate.
      for (let start = 0; start < ids.length; start += 4) {
        const batch = ids.slice(start, start + 4), results = await Promise.allSettled(batch.map(id => options.read(`/api/quota/${encodeURIComponent(id)}`)));
        if (!valid()) return false;
        results.forEach((res, idx) => {
          const id = batch[idx];
          try {
            if (res.status === 'rejected') throw res.reason;
            const body = record(res.value);
            if (body.providerId !== id) throw new Error('Invalid quota provider identity');
            if (body.ok === false && body.configured === false && text(body.error)) throw new Error(text(body.error));
            const group = headerQuotaGroup(res.value, record(preferences.usageSelectedModels), nowFn());
            if (group?.error && !group.rows.length) throw new Error(group.error);
            if (group) next.set(id, group); else next.delete(id);
            try { fetchedBuiltins.push(usageResultFrom(res.value, id)); } catch {}
          } catch (c) { const prev = next.get(id); if (prev) next.set(id, { ...prev, stale: true, error: errMsg(c) }); else errors.push(errMsg(c)); }
        });
      }
      const fetchedMagpie: ProviderResult[] = [], replacedMagpieSources: string[] = [];
      let magpieSucceeded = false, replaceAllMagpie = false;
      if (magpie.status === 'fulfilled' && Array.isArray(record(magpie.value).sources)) {
        magpieSucceeded = true;
        const body = record(magpie.value), sources = body.sources as unknown[], reported = new Set<string>();
        let incomplete = body.incomplete === true, anySourceFailed = false;
        if (incomplete) errors.push('Magpie discovery is incomplete');
        if (sources.length > 32) { incomplete = true; errors.push('Quota source limit exceeded'); }
        for (const raw of sources.slice(0, 32)) {
          const src = record(raw), sourceId = text(src.id);
          if (!sourceId || !Array.isArray(src.results)) { incomplete = true; errors.push('Invalid Magpie quota source'); continue; }
          reported.add(sourceId);
          const failed = !!src.error && src.clearPrevious !== true && src.results.length === 0, staged: HeaderQuotaGroup[] = [], stagedRaw: Array<[string, ProviderResult]> = [], srcErrs: string[] = [];
          const srcRaw: ProviderResult[] = [];
          if (src.results.length > 200) srcErrs.push('Quota provider limit exceeded');
          for (const res of src.results.slice(0, 200)) {
            try {
              const item = record(res);
              if (!isValidMagpieResult(item, sourceId)) throw new Error('Invalid Magpie quota identity');
              let parsedItem: ProviderResult | undefined;
              try { parsedItem = usageResultFrom(item); srcRaw.push(parsedItem); } catch {}
              if (hidden.includes(item.providerId)) continue;
              const group = headerQuotaGroup(item, record(preferences.usageSelectedModels), nowFn());
              if (group) { staged.push(group); if (parsedItem) stagedRaw.push([group.id, parsedItem]); }
            } catch (c) { srcErrs.push(errMsg(c)); }
          }
          if (failed || srcErrs.length) { anySourceFailed = true; markStale(next, g => g.sourceId === sourceId, text(src.error) || srcErrs[0]); }
          else {
            replacedMagpieSources.push(sourceId);
            for (const [id, g] of next) if (g.sourceId === sourceId) { next.delete(id); rawMagpie.delete(id); }
          }
          fetchedMagpie.push(...srcRaw);
          if (text(src.error)) errors.push(text(src.error));
          errors.push(...srcErrs);
          for (const g of staged) next.set(g.id, g);
          for (const [id, rawItem] of stagedRaw) rawMagpie.set(id, rawItem);
        }
        replaceAllMagpie = !incomplete && !anySourceFailed;
        if (incomplete) markStale(next, g => !!g.sourceId && !reported.has(g.sourceId), 'Magpie discovery is incomplete');
        else for (const [id, g] of next) if (g.sourceId && !reported.has(g.sourceId)) { next.delete(id); rawMagpie.delete(id); }
      } else {
        errors.push(magpie.status === 'rejected' ? errMsg(magpie.reason) : 'Invalid Magpie quota response');
        markStale(next, g => !!g.sourceId);
      }
      for (const [id, g] of next) if (hidden.includes(id) || (options.remote && !g.sourceId && !dropdown.includes(id))) next.delete(id);
      if (!valid()) return false;
      const groups = orderGroups([...QUOTA_PROVIDERS.flatMap(({ id, name }) => { const g = next.get(id); return g && dropdown.includes(id) ? [{ ...g, name }] : []; }), ...[...next.values()].filter(g => g.sourceId)]);
      publish({ loading: false, loaded: true, groups, errors, itemError: null, displayMode: preferences.usageDisplayMode === 'remaining' ? 'remaining' : 'usage', timeFormat: preferences.timeFormatPreference === '12h' || preferences.timeFormatPreference === '24h' ? preferences.timeFormatPreference : 'auto', ...(refreshingMagpie.size ? { refreshingKeys: refreshingKeys() } : {}) });
      const allOk = errors.length === 0 && !groups.some(g => g.error || g.rows.some(r => r.accountError));
      if (options.cache && (settings.status === 'fulfilled' || fetchedBuiltins.length > 0 || removeBuiltinIds.length > 0 || magpieSucceeded)) {
        writingCache = true;
        try {
          options.cache.merge({
            ...(fetchedBuiltins.length ? { builtins: fetchedBuiltins } : {}),
            ...(removeBuiltinIds.length ? { removeBuiltinIds } : {}),
            ...(magpieSucceeded ? { magpie: { replaceAll: replaceAllMagpie, replaceSourceIds: replacedMagpieSources, results: fetchedMagpie } } : {}),
            ...(settings.status === 'fulfilled' ? { preferences: toSharedPreferences(preferences) } : {}),
          }, { confirmed: allOk, now: nowFn() });
        } finally { writingCache = false; }
      }
      return allOk;
    }, force);
  };

  function refreshMagpieItem(refreshKey: string): Promise<boolean> {
    if (!alive || !options.current() || !options.write) return Promise.resolve(false);
    const target = resolveOpaqueTarget(refreshKey); if (!target) return Promise.resolve(false);
    const existing = refreshingMagpie.get(refreshKey); if (existing) return existing.flight;
    if (isMagpieRefreshConflict([...refreshingMagpie.values()].map(e => e.targetKey), target)) return Promise.resolve(false);
    const targetKey = magpieRefreshKey(target);
    let flight!: Promise<boolean>;
    flight = (async () => {
      try {
        const body = record(await options.write!(`/api/quota/magpie/refresh?directory=${encodeURIComponent(options.directory)}`, 'POST', { sourceId: target.sourceId, provider: target.provider, ...(target.user ? { user: target.user } : {}) }));
        if (!alive || !options.current()) return false;
        if (text(body.sourceId) !== target.sourceId) throw new Error('Invalid Magpie quota refresh response');
        if (body.result != null) {
          const parsed = usageResultFrom(body.result);
          if (!isValidMagpieResult(parsed, target.sourceId)) throw new Error('Invalid Magpie quota refresh response');
          const merged = mergeMagpieRefreshResult([...rawMagpie.values()], parsed, target).find(i => i.providerId === parsed.providerId) ?? parsed;
          rawMagpie.set(merged.providerId, merged);
          const updated = headerQuotaGroup(merged, record(preferences.usageSelectedModels), nowFn());
          if (updated) publish({ ...snapshot, groups: snapshot.groups.some(g => g.id === updated.id) ? snapshot.groups.map(g => g.id === updated.id ? updated : g) : orderGroups([...snapshot.groups, updated]), itemError: null, refreshingKeys: refreshingKeys() });
          if (options.cache) {
            writingCache = true;
            try { options.cache.merge({ magpie: { results: [merged] } }, { confirmed: false, now: nowFn() }); }
            finally { writingCache = false; }
          }
        }
        return true;
      } catch (c) { if (alive && options.current()) publish({ ...snapshot, itemError: errMsg(c), refreshingKeys: refreshingKeys() }); return false; }
      finally { if (refreshingMagpie.get(refreshKey)?.flight === flight) refreshingMagpie.delete(refreshKey); if (alive && options.current()) publish({ ...snapshot, refreshingKeys: refreshingKeys() }); }
    })();
    refreshingMagpie.set(refreshKey, { targetKey, flight }); publish({ ...snapshot, itemError: null, refreshingKeys: refreshingKeys() }); return flight;
  }
  return { refresh, refreshMagpieItem, dispose: () => { alive = false; unsubscribeCache?.(); unsubscribeCache = undefined; swr.suspend(); preferences = {}; rawMagpie.clear(); refreshingMagpie.clear(); snapshot = emptySnapshot(); } };
}

export const headerQuotaValue = (row: HeaderQuotaRow, mode: 'usage' | 'remaining') => { const v = mode === 'remaining' ? row.window.remainingPercent : row.window.usedPercent; return row.window.valueLabel ?? (v === null ? '—' : `${Math.round(v)}%`); };

export function headerQuotaReset(window: UsageWindow, timeFormat: 'auto' | '12h' | '24h', now = Date.now(), locale?: string, formatCountdown?: (count: number, unit: 'minute' | 'hour') => string) {
  const fallback = window.resetAfterFormatted || window.resetAtFormatted || '';
  if (!window.resetAt) return fallback;
  const date = new Date(window.resetAt); if (!Number.isFinite(date.getTime())) return fallback;
  try {
    const today = new Date(now), tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1);
    const sameDay = date.toDateString() === today.toDateString(), mins = Math.max(1, Math.round((window.resetAt - now) / 60_000));
    const clock = { hour: 'numeric', minute: '2-digit', ...(timeFormat === 'auto' ? {} : { hour12: timeFormat === '12h' }) } as const;
    if (window.resetAt > now) {
      const rel = typeof Intl.RelativeTimeFormat === 'function' ? new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }) : undefined;
      if ((rel || formatCountdown) && (mins < 60 || sameDay)) { const unit = mins < 60 ? 'minute' : 'hour', count = unit === 'minute' ? mins : Math.round(mins / 60); return rel?.format(count, unit) ?? formatCountdown?.(count, unit) ?? fallback; }
      if (rel && date.toDateString() === tomorrow.toDateString()) return `${rel.format(1, 'day')} ${new Intl.DateTimeFormat(locale, clock).format(date)}`;
    }
    const dayStart = (v: Date) => new Date(v.getFullYear(), v.getMonth(), v.getDate()).getTime(), days = Math.round((dayStart(date) - dayStart(today)) / 86_400_000);
    const calendar: Intl.DateTimeFormatOptions = days <= 0 ? {} : days <= 6 - ((today.getDay() + 6) % 7) ? { weekday: 'short' } : { month: 'short', day: 'numeric' };
    return new Intl.DateTimeFormat(locale, { ...calendar, ...clock }).format(date);
  } catch { return fallback; }
}
