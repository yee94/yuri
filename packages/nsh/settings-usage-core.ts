import { isEmpty, shake, unique } from 'radashi';
import { strictRecord } from './model';
import { compactQuotaTitle } from './usage-dashboard-core';
import type { ProviderResult, QuotaProviderId, UsageWindow } from '../ui/src/types/quota';
import { QUOTA_PROVIDERS, quotaProviders } from '../ui/src/lib/quota/providers';
import { getAllModelFamilies, getDisplayModelName, getDefaultModels, groupModelsByFamilyWithGetter, sortModelFamilies } from '../ui/src/lib/quota/model-families';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { createSettingsLaneOwner, scopedSettingsPath, settingsObject, type SettingsRequest, type SettingsRequestLane } from './settings-protocol';
import { defaultUsageSelectedModels, toggleUsageSelectedModel } from '../ui/src/lib/quota/model-selection-core.js';
import { isMagpieRefreshConflict, magpieRefreshKey, mergeMagpieRefreshResult, preserveMagpieManualRefresh, resolveMagpieRefreshTarget, type MagpieRefreshTarget } from '../ui/src/lib/quota/magpieRefresh';
import type { HostUsageQuotaCache } from './usage-insights-cache';
import type { UsageQuotaPreferences } from './usage-insights-core';

const valueHelpers = createUsageQuotaHelpers({ t: key => key, formatTimeForPreference: () => '', formatDateTimeForPreference: () => '' });
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const object = (v: unknown) => strictRecord(v, 'Invalid usage response');

export function usageAccountRows(result: ProviderResult) {
  const usage = result.usage;
  if (!usage) return [];
  if (usage.accounts?.length) return usage.accounts.map(a => ({ ...a, windows: Object.entries(a.windows), account: true }));
  return Object.keys(usage.windows ?? {}).length ? [{ id: result.providerId, name: '', user: '', plan: '', kind: '', from: '', balance: '', readAt: null, stale: false, manualRefresh: false, error: '', windows: Object.entries(usage.windows), account: false }] : [];
}
export function usageValueLabel(window: UsageWindow, mode: 'usage' | 'remaining' = 'usage'): string {
  const raw = mode === 'remaining' ? window.remainingPercent : window.usedPercent, pct = isNum(raw) ? raw : null;
  return window.disablePace && window.valueLabel && pct !== null ? `${valueHelpers.formatQuotaValueLabel(null, pct)} · ${window.valueLabel}` : valueHelpers.formatQuotaValueLabel(window.valueLabel, pct);
}

type UsageSettings = Record<string, unknown> & { usageSelectedModels?: Record<string, string[]> };
export const usageModelPatch = (settings: UsageSettings, provider: string, model: string, enabled: boolean) => toggleUsageSelectedModel(settings.usageSelectedModels ?? {}, provider, model, enabled);
export function usageHeaderProviders(settings: UsageSettings, results: ProviderResult[]): string[] {
  const hidden = Array.isArray(settings.magpieHiddenProviders) ? settings.magpieHiddenProviders : [];
  const saved = Array.isArray(settings.usageDropdownProviders) ? settings.usageDropdownProviders.filter((id): id is string => typeof id === 'string') : QUOTA_PROVIDERS.map(p => p.id);
  return unique([...saved.filter(id => !id.startsWith('magpie:')), ...results.filter(r => r.source === 'magpie' && !hidden.includes(r.providerId)).map(r => r.providerId)]);
}
function usageHeaderPatch(settings: UsageSettings, results: ProviderResult[], provider: string, enabled: boolean) {
  const prior = usageHeaderProviders(settings, results), hidden = Array.isArray(settings.magpieHiddenProviders) ? settings.magpieHiddenProviders.filter((id): id is string => typeof id === 'string') : [];
  return { usageDropdownProviders: enabled ? unique([...prior, provider]) : prior.filter(id => id !== provider), ...(provider.startsWith('magpie:') ? { magpieHiddenProviders: enabled ? hidden.filter(id => id !== provider) : unique([...hidden, provider]) } : {}) };
}
export function usageModelGroups(result: ProviderResult) {
  const models = Object.entries(result.usage?.models ?? {}).filter(([, m]) => Object.keys(m.windows).length).map(([id, m]) => ({ id, name: getDisplayModelName(id), windows: Object.entries(m.windows) }));
  const grouped = groupModelsByFamilyWithGetter(models, m => m.id, result.providerId);
  return [...sortModelFamilies(getAllModelFamilies(result.providerId)).map(f => ({ id: f.id, label: f.label, models: grouped.get(f.id) ?? [] })), { id: 'other', label: null, models: grouped.get(null) ?? [] }].filter(g => g.models.length);
}
export function usageModelSelection(settings: UsageSettings, result: ProviderResult): string[] {
  if (Object.prototype.hasOwnProperty.call(settings.usageSelectedModels ?? {}, result.providerId)) return settings.usageSelectedModels?.[result.providerId] ?? [];
  return getDefaultModels(result.providerId, Object.entries(result.usage?.models ?? {}).filter(([, m]) => Object.keys(m.windows).length).map(([id]) => id));
}
function usageSettingsFrom(value: unknown): UsageSettings {
  const settings = settingsObject(value);
  if (settings.usageSelectedModels !== undefined) {
    for (const models of Object.values(settingsObject(settings.usageSelectedModels))) if (!Array.isArray(models) || models.some(m => typeof m !== 'string')) throw new Error('Invalid usage model selections');
  }
  return settings as UsageSettings;
}
export function usageResultFrom(value: unknown, expectedID?: string): ProviderResult {
  const result = object(value);
  if (typeof result.providerId !== 'string' || !result.providerId || expectedID && result.providerId !== expectedID || typeof result.providerName !== 'string' || typeof result.configured !== 'boolean' || typeof result.ok !== 'boolean' || !isNum(result.fetchedAt)) throw new Error('Invalid usage provider');
  const checkWindows = (rawWindows: unknown) => {
    for (const raw of Object.values(object(rawWindows))) {
      const w = object(raw);
      for (const f of ['usedPercent', 'remainingPercent', 'windowSeconds', 'resetAfterSeconds', 'resetAt']) if (w[f] != null && !isNum(w[f])) throw new Error('Invalid quota window');
      for (const f of ['label', 'valueLabel', 'resetAfterFormatted', 'resetAtFormatted']) if (w[f] != null && typeof w[f] !== 'string') throw new Error('Invalid quota label');
      if (w.disablePace !== undefined && typeof w.disablePace !== 'boolean') throw new Error('Invalid quota pace flag');
    }
  };
  if (result.usage !== null) {
    const u = object(result.usage);
    if (u.accountLabel != null && typeof u.accountLabel !== 'string') throw new Error('Invalid quota account label');
    if (u.windows !== undefined) checkWindows(u.windows);
    if (u.accounts !== undefined) {
      if (!Array.isArray(u.accounts)) throw new Error('Invalid quota accounts');
      for (const raw of u.accounts) {
        const a = object(raw);
        if (typeof a.id !== 'string' || !a.id || typeof a.name !== 'string') throw new Error('Invalid quota account');
        for (const f of ['user', 'plan', 'from', 'error']) if (a[f] !== undefined && typeof a[f] !== 'string') throw new Error('Invalid quota account detail');
        if (a.readAt != null && !isNum(a.readAt)) throw new Error('Invalid quota read timestamp');
        if (a.stale !== undefined && typeof a.stale !== 'boolean') throw new Error('Invalid quota cache status');
        if (a.manualRefresh !== undefined && typeof a.manualRefresh !== 'boolean') throw new Error('Invalid quota refresh mode');
        checkWindows(a.windows);
      }
    }
    if (u.models !== undefined) for (const m of Object.values(object(u.models))) checkWindows(object(m).windows);
  }
  return result as unknown as ProviderResult;
}

export type UsageState = {
  settings: UsageSettings | null; results: ProviderResult[]; errors: Record<string, true>;
  refreshing: boolean; refreshingItems: Record<string, true>; writing: boolean; settingsFailed: boolean; preferenceFailed: boolean;
  draft: Record<string, unknown> | null; recovery: boolean; now: number; selectedProviderId: QuotaProviderId | null;
  magpieSources: Array<{ id: string; identified: boolean; error: boolean; resultCount: number }>;
};
export type UsagePreferencePatch = { usageLowQuotaPercent?: number; usageAutoRefresh?: boolean; usageRefreshIntervalMs?: number; usageDisplayMode?: 'usage' | 'remaining'; usageShowPredValues?: boolean; magpieUsageUrl?: string };
export const lowQuotaPercent = (v: unknown) => v === 10 || v === 30 ? v : 20;
type UsageIntent = { order: { from: string; to: string } | null } | { model: string; provider: QuotaProviderId; enabled: boolean } | { header: QuotaProviderId; enabled: boolean } | { defaults: QuotaProviderId; models: string[] } | { preference: UsagePreferencePatch };
type UsageDependencies = { send: SettingsRequest; current: () => boolean; changed?: (value: UsageState) => void; directory?: string; providers?: readonly QuotaProviderId[]; selectedProviderId?: string | null; defaultsEnabled?: boolean; displayClock?: boolean; onSelectedProvider?: (provider: QuotaProviderId) => void; initialResults?: ProviderResult[]; quotaCache?: HostUsageQuotaCache | null; now?: () => number };

const stringList = (v: unknown): string[] | undefined => Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : undefined;
function orderedUsageProviders(settings: UsageSettings | null, results: ProviderResult[]) {
  return quotaProviders(results, stringList(settings?.usageProviderOrder));
}

export function usageProviderSections(settings: UsageSettings | null, results: ProviderResult[]) {
  const enabled = new Set(usageHeaderProviders(settings ?? {}, results));
  const byId = new Map(results.map(r => [r.providerId, r]));
  const services = orderedUsageProviders(settings, results);
  const visible: typeof services = [], inactive: Array<typeof services[number] & { configured: boolean }> = [];
  for (const service of services) {
    const result = byId.get(service.id);
    const row = result?.source === 'magpie' ? { ...service, name: compactQuotaTitle(result) } : service;
    if (result?.configured && enabled.has(service.id)) visible.push(row);
    else inactive.push({ ...row, configured: !!result?.configured });
  }
  return { visible, inactive };
}

/** Rebase a drop on the latest Host order, retaining temporarily unavailable services. */
function moveUsageProvider(settings: UsageSettings, results: ProviderResult[], from: string, to: string) {
  const ids = orderedUsageProviders(settings, results).map(p => p.id);
  if (from === to || !ids.some(id => id === from) || !ids.some(id => id === to)) return null;
  const next = unique([...(stringList(settings.usageProviderOrder) ?? []), ...ids]);
  const index = next.indexOf(to);
  next.splice(next.indexOf(from), 1);
  next.splice(index, 0, from);
  return { usageProviderOrder: next };
}
function extractQuotaPreferences(settings: UsageSettings | null): UsageQuotaPreferences | null {
  if (!settings) return null;
  const prefs: UsageQuotaPreferences = shake({
    usageProviderOrder: stringList(settings.usageProviderOrder),
    usageLowQuotaPercent: lowQuotaPercent(settings.usageLowQuotaPercent),
    usageDropdownProviders: stringList(settings.usageDropdownProviders),
    magpieHiddenProviders: stringList(settings.magpieHiddenProviders),
    usageSelectedModels: settings.usageSelectedModels || undefined,
    usageDisplayMode: settings.usageDisplayMode === 'usage' || settings.usageDisplayMode === 'remaining' ? settings.usageDisplayMode : undefined,
    timeFormatPreference: settings.timeFormatPreference === 'auto' || settings.timeFormatPreference === '12h' || settings.timeFormatPreference === '24h' ? settings.timeFormatPreference : undefined,
    usageAutoRefresh: typeof settings.usageAutoRefresh === 'boolean' ? settings.usageAutoRefresh : undefined,
    usageRefreshIntervalMs: isNum(settings.usageRefreshIntervalMs) ? settings.usageRefreshIntervalMs : undefined,
    usageShowPredValues: typeof settings.usageShowPredValues === 'boolean' ? settings.usageShowPredValues : undefined,
    magpieUsageUrl: typeof settings.magpieUsageUrl === 'string' ? settings.magpieUsageUrl : undefined,
  });
  return isEmpty(prefs) ? null : prefs;
}
const settingsFromQuotaPreferences = (prefs: UsageQuotaPreferences | null | undefined): UsageSettings | null =>
  prefs && !isEmpty(prefs) ? ({ ...prefs } as UsageSettings) : null;

export const usageRefreshInterval = (settings: UsageSettings | null): number => isNum(settings?.usageRefreshIntervalMs) ? Math.max(30000, Math.min(300000, Math.round(settings.usageRefreshIntervalMs))) : 60000;
export const usageProviderChoice = (prior: string | null, results: ProviderResult[]): QuotaProviderId | null => prior && (QUOTA_PROVIDERS.some(p => p.id === prior) || results.some(r => r.providerId === prior)) ? prior as QuotaProviderId : results.length ? results.find(r => r.configured)?.providerId ?? QUOTA_PROVIDERS[0]?.id ?? null : null;

/** One page owner. No row owns a request/timer. A write attempt is never replayed by refresh/re-entry. */
export function createSettingsUsage(deps: UsageDependencies) {
  const transport = createSettingsLaneOwner(deps.send, deps.current), lanes = new Map<number, SettingsRequestLane>(), itemFlights = new Map<string, Promise<boolean>>(), defaultAttempts = new Set<string>();
  const origin = {}, clockNow = () => deps.now?.() ?? Date.now();
  const initialCache = deps.quotaCache?.read() ?? null;
  const initialResults = deps.initialResults?.length ? deps.initialResults : (initialCache?.results ?? []);
  let resumed = false, active = false, disposed = false, revision = 0, queued = false, pending: Promise<void> | null = null, intent: UsageIntent | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined, autoKey = '', nextAuto = Infinity, nextClock = Infinity;
  let state: UsageState = { settings: settingsFromQuotaPreferences(initialCache?.preferences), results: initialResults, errors: {}, refreshing: false, refreshingItems: {}, writing: false, settingsFailed: false, preferenceFailed: false, draft: null, recovery: false, now: clockNow(), selectedProviderId: usageProviderChoice(deps.selectedProviderId ?? null, initialResults), magpieSources: [] };

  const unsubQuotaCache = deps.quotaCache?.subscribe((snap, meta) => {
    if (disposed || meta.origin === origin) return;
    if (meta.source === 'disk' && state.results.length > 0) return;
    const nextSettings = snap.preferences ? ({ ...(state.settings ?? {}), ...snap.preferences } as UsageSettings) : state.settings;
    const nextResults = snap.results.length > 0 || meta.source === 'live' ? [...snap.results] : state.results;
    const selected = usageProviderChoice(state.selectedProviderId ?? deps.selectedProviderId ?? null, nextResults);
    state = { ...state, ...(nextSettings !== state.settings ? { settings: nextSettings } : {}), results: nextResults, selectedProviderId: selected, now: clockNow() };
    deps.changed?.(state);
    schedule();
  });

  const request = (token: number, path: string, method?: string, body?: unknown) => { const lane = lanes.get(token); return lane?.current() ? lane.request(path, method, body) : Promise.reject(new Error('settings_operation_stale')); };
  const current = (token: number) => !disposed && active && token === revision && lanes.get(token)?.current() === true;
  const publish = (patch: Partial<UsageState>) => { if (disposed || !transport.capture()?.current()) return; state = { ...state, ...patch }; deps.changed?.(state); schedule(); };

  function schedule() {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (!active || disposed || !transport.capture()?.current()) { autoKey = ''; nextAuto = nextClock = Infinity; return; }
    const now = Date.now(), interval = usageRefreshInterval(state.settings), key = `${state.settings?.usageAutoRefresh === true}:${interval}`;
    if (autoKey !== key) { autoKey = key; nextAuto = state.settings?.usageAutoRefresh === true ? now + interval : Infinity; }
    const countdown = deps.displayClock !== false && state.results.some(r => usageAccountRows(r).some(a => a.windows.some(([, w]) => w.disablePace && !!w.resetAt)) || Object.values(r.usage?.models ?? {}).some(m => Object.values(m.windows).some(w => w.disablePace && !!w.resetAt)));
    nextClock = countdown ? (Number.isFinite(nextClock) ? nextClock : now + 30000) : Infinity;
    const deadline = Math.min(nextClock, nextAuto);
    if (!Number.isFinite(deadline)) return;
    const rev = revision, lane = transport.capture();
    timer = setTimeout(() => {
      if (revision !== rev || !lane?.current() || !active || disposed) return;
      timer = undefined;
      const t = Date.now(), due = t >= nextAuto;
      if (due) nextAuto = t + usageRefreshInterval(state.settings);
      if (t >= nextClock) nextClock = t + 30000;
      publish({ now: t });
      if (due) void refresh(false);
    }, Math.max(0, deadline - now));
  }
  const matches = (settings: UsageSettings, desired: UsageIntent) => {
    if ('order' in desired) {
      const requested = stringList(state.draft?.usageProviderOrder), confirmed = stringList(settings.usageProviderOrder) ?? [];
      return !!requested && requested.length === confirmed.length && requested.every((id, i) => id === confirmed[i]);
    }
    if ('header' in desired) return usageHeaderProviders(settings, state.results).includes(desired.header) === desired.enabled;
    if ('preference' in desired) return Object.entries(desired.preference).every(([k, v]) => settings[k] === v);
    const provider = 'model' in desired ? desired.provider : desired.defaults;
    const requested = (state.draft?.usageSelectedModels as Record<string, string[]> | undefined)?.[provider], confirmed = settings.usageSelectedModels?.[provider];
    // Absence is not a durable empty selection: Web reapplies defaults on the next open.
    return !!requested && !!confirmed && requested.length === confirmed.length && requested.every((id, i) => id === confirmed[i]);
  };
  const readSettings = async (token: number) => {
    const settings = usageSettingsFrom(await request(token, '/api/config/settings'));
    if (!current(token)) return;
    let draft = state.draft;
    if (intent && matches(settings, intent)) { if ('defaults' in intent) defaultAttempts.delete(intent.defaults); draft = null; intent = null; }
    publish({ settings, settingsFailed: false, draft, recovery: false, preferenceFailed: draft !== null });
    deps.quotaCache?.merge({ preferences: extractQuotaPreferences(settings), fresh: false, now: clockNow(), origin });
  };
  const start = (work: (token: number) => Promise<void>) => {
    const token = revision, lane = transport.capture();
    if (!lane) return Promise.resolve();
    lanes.set(token, lane);
    let flight!: Promise<void>;
    flight = (async () => { try { await work(token); } finally { const own = pending === flight, valid = current(token); if (lanes.get(token) === lane && (own || token !== revision)) lanes.delete(token); if (own) { pending = null; if (valid) publish({ refreshing: false, writing: false }); if (queued && active && !disposed && transport.capture()?.current()) { queued = false; void refresh(); } } } })();
    return (pending = flight);
  };

  async function readMagpie(token: number) {
    try {
      const aggregate = object(await request(token, scopedSettingsPath('/api/quota/magpie?refresh=1', deps.directory)));
      if (!Array.isArray(aggregate.sources)) throw new Error('Invalid Magpie sources');
      let incomplete = aggregate.incomplete === true;
      const sources: Array<{ id: string; identified: boolean; error: boolean; clearPrevious: boolean; malformed: boolean; results: ProviderResult[] }> = [];
      for (const raw of aggregate.sources) {
        let src: Record<string, unknown>;
        try { src = object(raw); if (typeof src.id !== 'string' || !src.id) throw new Error(); } catch { incomplete = true; continue; }
        const p = { id: String(src.id), identified: src.identified === true, error: !!src.error, clearPrevious: src.clearPrevious === true, malformed: !Array.isArray(src.results), results: [] as ProviderResult[] };
        if (Array.isArray(src.results)) for (const r of src.results) { try { const parsed = usageResultFrom(r); if (parsed.source !== 'magpie' || parsed.sourceId !== src.id || !parsed.providerId.startsWith('magpie:')) throw new Error(); p.results.push(parsed); } catch { p.malformed = true; } }
        p.error ||= p.malformed; sources.push(p);
      }
      if (!current(token)) return;
      const prior = state.results, builtins = prior.filter(r => r.source !== 'magpie');
      const priorMagpie = new Map(prior.filter(r => r.source === 'magpie').map(r => [r.providerId, r]));
      const incoming: ProviderResult[] = [], nextErrors = Object.fromEntries(Object.entries(state.errors).filter(([id]) => QUOTA_PROVIDERS.some(p => p.id === id)));
      for (const s of sources) {
        // Fresh Magpie readings can omit the manual-refresh hint. Preserve it for the same account.
        const results = s.results.map(result => {
          const previous = priorMagpie.get(result.providerId);
          if (!previous || previous.sourceId !== s.id) return result;
          return preserveMagpieManualRefresh(previous, result);
        });
        if (s.error && !s.clearPrevious && (!results.length || s.malformed)) {
          nextErrors[s.id] = true;
          const retained = prior.filter(r => r.sourceId === s.id);
          for (const r of results) { const i = retained.findIndex(pr => pr.providerId === r.providerId); if (i < 0) retained.push(r); else retained[i] = r; }
          incoming.push(...retained);
        } else { if (s.error) nextErrors[s.id] = true; incoming.push(...results); }
      }
      if (incomplete) for (const r of prior.filter(r => r.source === 'magpie' && !sources.some(s => s.id === r.sourceId))) { incoming.push(r); nextErrors[r.sourceId ?? 'magpie'] = true; }
      if (incomplete && aggregate.incomplete !== true) nextErrors.magpie = true;
      publish({ results: [...builtins, ...incoming], errors: nextErrors, magpieSources: sources.map(s => ({ id: s.id, identified: s.identified, error: s.error, resultCount: s.results.length })) });
    } catch { if (current(token)) publish({ errors: { ...state.errors, magpie: true } }); }
  }

  async function refresh(reloadSettings = true) {
    if (!active || disposed || !transport.capture()?.current()) return;
    if (pending) return pending;
    return start(async token => {
      publish({ refreshing: true });
      if (reloadSettings || state.recovery || state.draft) { try { await readSettings(token); } catch { if (current(token)) publish({ settingsFailed: true }); } }
      if (!current(token)) return;
      const ids = deps.providers ?? QUOTA_PROVIDERS.map(p => p.id), outcomes = new Map<string, ProviderResult>(), errors = { ...state.errors };
      const mergeBuiltins = () => { const prior = state.results; return [...ids.flatMap(id => { const r = outcomes.get(id) ?? prior.find(x => x.providerId === id); return r ? [r] : []; }), ...prior.filter(r => r.source === 'magpie')]; };
      let index = 0;
      // At most four read requests in flight; one failed provider cannot erase its previous snapshot.
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
        while (index < ids.length && current(token)) {
          const id = ids[index++];
          try { outcomes.set(id, usageResultFrom(await request(token, `/api/quota/${encodeURIComponent(id)}`), id)); delete errors[id]; } catch { errors[id] = true; }
          if (current(token)) publish({ results: mergeBuiltins(), errors: { ...errors } });
        }
      }));
      if (!current(token)) return;
      publish({ results: mergeBuiltins(), errors });
      await readMagpie(token);
      if (!current(token)) return;
      const clean = !state.settingsFailed && Object.keys(state.errors).length === 0;
      deps.quotaCache?.merge({ results: state.results, preferences: extractQuotaPreferences(state.settings), fresh: clean, freshScope: 'all', now: clockNow(), origin });
      const selected = usageProviderChoice(state.selectedProviderId ?? deps.selectedProviderId ?? null, state.results);
      if (selected !== state.selectedProviderId) publish({ selectedProviderId: selected });
      if (selected) deps.onSelectedProvider?.(selected);
      const result = state.results.find(r => r.providerId === selected);
      if (!resumed && deps.defaultsEnabled && state.settings && !state.settingsFailed && !state.draft && !intent && result?.ok && !state.errors[result.providerId] && !state.errors[result.sourceId ?? result.providerId] && !defaultAttempts.has(result.providerId)) {
        const models = Object.entries(result.usage?.models ?? {}).filter(([, m]) => Object.keys(m.windows).length).map(([id]) => id);
        if (defaultUsageSelectedModels(state.settings.usageSelectedModels ?? {}, result.providerId, getDefaultModels(result.providerId, models))) { defaultAttempts.add(result.providerId); await commit({ defaults: result.providerId, models }, token); }
      }
    });
  }

  const patchFor = (settings: UsageSettings, desired: UsageIntent): Record<string, unknown> | null => {
    if ('order' in desired) return desired.order ? moveUsageProvider(settings, state.results, desired.order.from, desired.order.to) : { usageProviderOrder: [] };
    if ('defaults' in desired) return defaultUsageSelectedModels(settings.usageSelectedModels ?? {}, desired.defaults, getDefaultModels(desired.defaults, desired.models));
    if ('preference' in desired) return desired.preference;
    if ('header' in desired) return usageHeaderPatch(settings, state.results, desired.header, desired.enabled);
    return usageModelPatch({ ...settings, usageSelectedModels: { ...settings.usageSelectedModels, [desired.provider]: settings.usageSelectedModels?.[desired.provider] ?? usageModelSelection(settings, state.results.find(r => r.providerId === desired.provider)!) } }, desired.provider, desired.model, desired.enabled);
  };

  async function commit(desired: UsageIntent, token: number) {
    if (!state.settings || !current(token)) return;
    intent = desired;
    publish({ draft: patchFor(state.settings, desired), writing: true, preferenceFailed: false });
    let attempted = false, readAttempted = false;
    try {
      const fresh = usageSettingsFrom(await request(token, '/api/config/settings'));
      if (!current(token)) return;
      const patch = patchFor(fresh, desired);
      if (!patch) { if ('defaults' in desired) defaultAttempts.delete(desired.defaults); intent = null; publish({ settings: fresh, draft: null }); return; }
      publish({ draft: patch, recovery: true }); attempted = true;
      settingsObject(await request(token, '/api/config/settings', 'PUT', patch));
      if (!current(token)) return;
      readAttempted = true; await readSettings(token);
    } catch {
      if (!current(token)) return;
      // An ambiguous transport/ACK failure permits GET reconciliation only.
      if (attempted && !readAttempted) { try { await readSettings(token); } catch { if (current(token)) publish({ recovery: true }); } }
      if (intent && current(token)) publish({ preferenceFailed: true });
    }
    if (current(token) && !state.draft && 'preference' in desired && desired.preference.magpieUsageUrl !== undefined) {
      publish({ results: state.results.filter(r => r.source !== 'magpie'), magpieSources: [] }); await readMagpie(token);
      if (current(token)) deps.quotaCache?.merge({ results: state.results, preferences: extractQuotaPreferences(state.settings), fresh: false, now: clockNow(), origin });
    }
  }
  const write = (desired: UsageIntent) => !active || disposed || !transport.capture()?.current() || pending || !state.settings || state.recovery ? Promise.resolve() : start(token => commit(desired, token));

  async function refreshMagpieItem(target: MagpieRefreshTarget): Promise<boolean> {
    const lane = transport.capture();
    if (!active || disposed || !lane?.current()) return false;
    const sourceId = target.sourceId.trim(), provider = target.provider.trim(), user = typeof target.user === 'string' ? target.user : '';
    if (!sourceId || !provider) return false;
    const normalized: MagpieRefreshTarget = { sourceId, provider, user }, key = magpieRefreshKey(normalized), existing = itemFlights.get(key);
    if (existing) return existing;
    if (isMagpieRefreshConflict(itemFlights.keys(), normalized)) return true;
    const rev = revision;
    let flight!: Promise<boolean>;
    flight = (async (): Promise<boolean> => {
      publish({ refreshingItems: { ...state.refreshingItems, [key]: true } });
      try {
        const res = object(await lane.request('/api/quota/magpie/refresh', 'POST', { sourceId, provider, ...(user ? { user } : {}), ...(deps.directory ? { directory: deps.directory } : {}) }));
        if (disposed || !active || revision !== rev || !lane.current()) return false;
        if (res.sourceId !== sourceId || res.provider !== provider) throw new Error('Invalid Magpie refresh response');
        if (res.result != null) {
          const refreshed = usageResultFrom(res.result);
          if (refreshed.source !== 'magpie' || refreshed.sourceId !== sourceId || !refreshed.providerId.startsWith(`magpie:${sourceId}:`)) throw new Error('Invalid Magpie identity');
          const nextErrors = { ...state.errors }; delete nextErrors.magpie; delete nextErrors[sourceId]; delete nextErrors[refreshed.providerId];
          const results = mergeMagpieRefreshResult(state.results, refreshed, normalized);
          const mergedItem = results.find(i => i.providerId === refreshed.providerId) ?? refreshed;
          publish({ results, errors: nextErrors, now: clockNow() });
          deps.quotaCache?.merge({ upsertResults: [mergedItem], fresh: false, now: clockNow(), origin });
          return Boolean(mergedItem.ok);
        }
        return true;
      } catch (error) {
        if (disposed || !active || revision !== rev || !lane.current()) return false;
        if ((error as { body?: { clearPrevious?: boolean } } | null)?.body?.clearPrevious === true) {
          publish({ results: state.results.filter(r => r.sourceId !== sourceId), errors: { ...state.errors, [sourceId]: true } });
          deps.quotaCache?.merge({ replaceMagpieSourceIds: [sourceId], fresh: false, now: clockNow(), origin });
        }
        return false;
      } finally {
        if (itemFlights.get(key) === flight) itemFlights.delete(key);
        if (!disposed && revision === rev && lane.current() && state.refreshingItems[key]) { const next = { ...state.refreshingItems }; delete next[key]; publish({ refreshingItems: next }); }
      }
    })();
    itemFlights.set(key, flight);
    return flight;
  }

  return {
    replaceLane(next: SettingsRequestLane | null) { transport.replaceLane(next); resumed = true; revision++; active = false; queued = false; pending = null; itemFlights.clear(); state = { ...state, refreshing: false, refreshingItems: {}, writing: false }; deps.changed?.(state); schedule(); },
    state: () => state, refresh, refreshMagpieItem,
    /** A cached snapshot fills only an empty display; any Host answer already shown wins. */
    seedResults(results: ProviderResult[]) { if (disposed || state.results.length > 0 || results.length === 0) return; state = { ...state, results }; deps.changed?.(state); },
    setActive(next: boolean) {
      if (disposed || active === next) return;
      active = next; revision++;
      if (active) publish({ now: clockNow() });
      else { itemFlights.clear(); if (Object.keys(state.refreshingItems).length) { state = { ...state, refreshingItems: {} }; deps.changed?.(state); } schedule(); }
      if (!active) { queued = false; return; }
      if (pending) queued = true;
      else if (!deps.quotaCache?.isFresh('all', undefined, clockNow()) || state.recovery || state.draft || state.settingsFailed || !state.settings) void refresh();
    },
    selectProvider(provider: QuotaProviderId) { if (!QUOTA_PROVIDERS.some(i => i.id === provider) && !state.results.some(r => r.providerId === provider)) return; publish({ selectedProviderId: provider }); deps.onSelectedProvider?.(provider); },
    selectModel(provider: QuotaProviderId, model: string, enabled: boolean) { const r = state.results.find(x => x.providerId === provider); return !r || !Object.prototype.hasOwnProperty.call(r.usage?.models ?? {}, model) ? Promise.resolve() : write({ provider, model, enabled }); },
    selectHeader: (header: QuotaProviderId, enabled: boolean) => state.results.some(r => r.providerId === header) ? write({ header, enabled }) : Promise.resolve(),
    moveProvider: (from: string, to: string) => from === to ? Promise.resolve() : write({ order: { from, to } }),
    resetOrder: () => write({ order: null }),
    setPreference(patch: UsagePreferencePatch) {
      if (patch.usageLowQuotaPercent !== undefined && Object.keys(patch).length === 1 && lowQuotaPercent(patch.usageLowQuotaPercent) === patch.usageLowQuotaPercent) return write({ preference: patch });
      if (!Object.keys(patch).length || Object.entries(patch).some(([k, v]) => !['usageAutoRefresh', 'usageRefreshIntervalMs', 'usageDisplayMode', 'usageShowPredValues', 'magpieUsageUrl'].includes(k) || ['usageAutoRefresh', 'usageShowPredValues'].includes(k) && typeof v !== 'boolean' || k === 'usageRefreshIntervalMs' && !isNum(v) || k === 'usageDisplayMode' && v !== 'usage' && v !== 'remaining' || k === 'magpieUsageUrl' && typeof v !== 'string')) return Promise.resolve();
      const normalized = { ...patch, ...(patch.usageRefreshIntervalMs !== undefined ? { usageRefreshIntervalMs: usageRefreshInterval(patch) } : {}), ...(patch.magpieUsageUrl !== undefined ? { magpieUsageUrl: patch.magpieUsageUrl.trim() } : {}) };
      if (normalized.magpieUsageUrl) { try { const u = new URL(normalized.magpieUsageUrl); if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error(); } catch { publish({ draft: normalized, preferenceFailed: true }); return Promise.resolve(); } }
      return write({ preference: normalized });
    },
    dispose() { disposed = true; active = false; queued = false; revision++; itemFlights.clear(); unsubQuotaCache?.(); schedule(); },
  };
}

export { magpieRefreshKey, resolveMagpieRefreshTarget, type MagpieRefreshTarget };
