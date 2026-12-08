import { list, record, text, type Row } from './model';
import { getModelDisplayName } from '../ui/src/lib/modelDisplay';
import { orderModelVariants } from '../ui/src/lib/modelVariantOrder';
import { buildModelSearchText, matchesModelSearch, scoreModelSearch } from '../ui/src/lib/search/modelSearch';

export type ModelRef = { providerID: string; modelID: string; variant?: string };
export type PickerModel = ModelRef & { provider: Row; model: Row };
export type PickerRow = { key: string; section: 'favorite' | 'recent' | 'provider' | 'search'; providerID?: string; title?: string; entry?: PickerModel };

/** NSH Sheet includes the home-indicator region; Web's 72dvh uses app content. */
export const pickerSheetHeight = (windowHeight: number, insets: { top: number; bottom: number }, expanded = false) => Math.max(0, windowHeight - insets.top - insets.bottom) * (expanded ? 0.98 : 0.72) + insets.bottom;
export function pickerPreferences(value: unknown): Row | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = record(value);
  return row.ok === false || row.success === false || ['favoriteModels', 'recentModels', 'hiddenModels', 'providerOrder'].some(k => row[k] !== undefined && !Array.isArray(row[k])) ? undefined : row;
}
export const modelRefs = (value: unknown): ModelRef[] => list(value).filter(r => text(r.providerID) && text(r.modelID)).map(r => ({ providerID: text(r.providerID), modelID: text(r.modelID), ...(text(r.variant) ? { variant: text(r.variant) } : {}) }));
export const wireModelOf = (ref: ModelRef) => ({ providerID: ref.providerID, id: ref.modelID, ...(ref.variant ? { variant: ref.variant } : {}) });
export const variantHostID = (hostID: string, remote?: { hubId: string; hostId: string; instanceId: string }) => remote ? JSON.stringify([hostID, remote.hubId, remote.hostId, remote.instanceId]) : hostID;
export const sameModel = (a: ModelRef, b: ModelRef) => a.providerID === b.providerID && a.modelID === b.modelID;
export const modelKey = (entry: ModelRef) => JSON.stringify([entry.providerID, entry.modelID]);
const fastModelKey = (providerID: string, modelID: string) => `${providerID}\0${modelID}`;
const variantKeysCache = new WeakMap<object, string[]>();
export type PickerPreferenceIndex = { favoriteKeys: Set<string>; favoriteVariants: Map<string, string>; recentVariants: Map<string, string> };
export function createPickerPreferenceIndex(preferences: Row): PickerPreferenceIndex {
  const favoriteKeys = new Set<string>(), favoriteVariants = new Map<string, string>(), recentVariants = new Map<string, string>();
  const favs = modelRefs(preferences.favoriteModels), recents = modelRefs(preferences.recentModels);
  for (let i = 0; i < favs.length; i++) {
    const r = favs[i]!, k = fastModelKey(r.providerID, r.modelID);
    favoriteKeys.add(k);
    if (r.variant && !favoriteVariants.has(k)) favoriteVariants.set(k, r.variant);
  }
  for (let i = 0; i < recents.length; i++) {
    const r = recents[i]!, k = fastModelKey(r.providerID, r.modelID);
    if (r.variant && !recentVariants.has(k)) recentVariants.set(k, r.variant);
  }
  return { favoriteKeys, favoriteVariants, recentVariants };
}
export const isFavoriteModel = (entry: ModelRef, index: PickerPreferenceIndex) => index.favoriteKeys.has(fastModelKey(entry.providerID, entry.modelID));
export const modelLabel = (entry: PickerModel) => getModelDisplayName(entry.model, entry.modelID, { maxLength: 40 });
export const modelSearchText = (entry: PickerModel) => buildModelSearchText({ providerName: text(entry.provider.name), providerID: entry.providerID, modelName: modelLabel(entry), modelID: entry.modelID });
export const modelMatches = (entry: PickerModel, query: string) => matchesModelSearch(modelSearchText(entry), query);
export const liftSelectedProvider = <T extends { providerID: string }>(providers: readonly T[], selectedProviderID?: string): T[] => { const result = [...providers], i = selectedProviderID ? result.findIndex(p => p.providerID === selectedProviderID) : -1; return i > 0 ? [result.splice(i, 1)[0]!, ...result] : result; };

export function rankPickerSearchEntries(entries: readonly PickerModel[], query: string, preferences: Row, selectedModel?: ModelRef | null): PickerModel[] {
  const recency = new Map<string, number>(), recents = modelRefs(preferences.recentModels), favs = modelRefs(preferences.favoriteModels);
  (selectedModel?.providerID && selectedModel.modelID ? [selectedModel, ...recents] : recents).forEach((r, i) => { const k = modelKey(r); if (!recency.has(k)) recency.set(k, i); });
  const favKeys = new Set(favs.map(modelKey)), variants = new Map<string, string>();
  for (const r of [...recents, ...favs]) if (r.variant !== undefined) variants.set(modelKey(r), r.variant);
  return entries.flatMap(entry => {
    const k = modelKey(entry), score = scoreModelSearch(modelLabel(entry), text(entry.provider.name) || entry.providerID, query, { recencyRank: recency.get(k), favorite: favKeys.has(k), selectedProvider: selectedModel?.providerID === entry.providerID, searchText: modelSearchText(entry) });
    if (score <= 0) return [];
    const variant = variants.get(k);
    return [{ entry: variant === undefined ? entry : { ...entry, variant }, score }];
  }).sort((a, b) => b.score - a.score).map(i => i.entry);
}

export function rankedPickerGroups(entries: readonly PickerModel[], query: string, preferences: Row, selectedModel?: ModelRef | null) {
  const trimmed = query.trim(), grouped = new Map<string, { providerID: string; provider: Row; entries: PickerModel[] }>();
  for (const entry of trimmed ? rankPickerSearchEntries(entries, query, preferences, selectedModel) : entries) {
    const g = grouped.get(entry.providerID); if (g) g.entries.push(entry); else grouped.set(entry.providerID, { providerID: entry.providerID, provider: entry.provider, entries: [entry] });
  }
  return trimmed ? [...grouped.values()] : liftSelectedProvider([...grouped.values()], selectedModel?.providerID);
}

export function pickerModels(providers: Row[], preferences: Row): PickerModel[] {
  const hidden = modelRefs(preferences.hiddenModels), order = Array.isArray(preferences.providerOrder) ? preferences.providerOrder : [];
  const hiddenKeys = hidden.length ? new Set(hidden.map(r => fastModelKey(r.providerID, r.modelID))) : null;
  const orderMap = order.length ? new Map<unknown, number>(order.map((id, i) => [id, i])) : null;
  const fallbackRank = order.length;
  const rank = (p: Row) => orderMap?.get(p.id) ?? fallbackRank;
  const sortedProviders = providers.filter(p => text(p.id).trim() !== 'opencode').sort((a, b) => rank(a) - rank(b));
  const out: PickerModel[] = [];
  for (let i = 0; i < sortedProviders.length; i++) {
    const provider = sortedProviders[i]!, providerID = text(provider.id);
    const models = record(provider.models);
    for (const raw of Object.values(models)) {
      const model = record(raw), modelID = text(model.id);
      if (!modelID || model.hidden === true) continue;
      if (hiddenKeys?.has(fastModelKey(providerID, modelID))) continue;
      out.push({ provider, model, providerID, modelID });
    }
  }
  return out;
}

export function pickerLists(entries: PickerModel[], preferences: Row, selected: ModelRef) {
  const byKey = new Map<string, PickerModel>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!, k = fastModelKey(entry.providerID, entry.modelID);
    if (!byKey.has(k)) byKey.set(k, entry);
  }
  const resolve = (refs: ModelRef[]) => {
    const resolved: PickerModel[] = [];
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i]!, e = byKey.get(fastModelKey(r.providerID, r.modelID));
      if (e) resolved.push({ ...e, ...r });
    }
    return resolved;
  };
  const favorites = resolve(modelRefs(preferences.favoriteModels));
  const favoriteKeys = favorites.length ? new Set(favorites.map(f => fastModelKey(f.providerID, f.modelID))) : null;
  const recents = resolve(modelRefs(preferences.recentModels)).filter(e => !favoriteKeys?.has(fastModelKey(e.providerID, e.modelID)));
  const selectedKey = selected.providerID && selected.modelID ? fastModelKey(selected.providerID, selected.modelID) : '';
  if (selectedKey && !favoriteKeys?.has(selectedKey)) {
    const current = recents.find(e => sameModel(e, selected)) || byKey.get(selectedKey);
    if (current) return { favorites, recents: [current, ...recents.filter(e => !sameModel(e, selected))] };
  }
  return { favorites, recents };
}

export const pickerModelRows = (section: PickerRow['section'], entries: readonly PickerModel[]): PickerRow[] => entries.map(entry => ({ key: `${section}:${modelKey(entry)}`, section, providerID: entry.providerID, entry }));
/** Headings and models share one list, so every section reuses the same recycled cells. */
export const pickerBrowseRows = (lists: ReturnType<typeof pickerLists>, groups: ReturnType<typeof rankedPickerGroups>, titles: { favorites: string; recents: string }): PickerRow[] => [
  ...(lists.favorites.length ? [{ key: 'heading:favorite', section: 'favorite' as const, title: titles.favorites }, ...pickerModelRows('favorite', lists.favorites)] : []),
  ...(lists.recents.length ? [{ key: 'heading:recent', section: 'recent' as const, title: titles.recents }, ...pickerModelRows('recent', lists.recents)] : []),
  ...groups.flatMap(g => [{ key: `heading:provider:${g.providerID}`, section: 'provider' as const, providerID: g.providerID, title: text(g.provider.name) || g.providerID }, ...pickerModelRows('provider', g.entries)]),
];

export const modelVariants = (entry: PickerModel): string[] => {
  const raw = entry.model.variants;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  let cached = variantKeysCache.get(raw);
  if (!cached) { cached = Object.keys(raw); variantKeysCache.set(raw, cached); }
  return cached;
};
export function resolvedVariant(entry: PickerModel, selected: ModelRef, preferences: Row, preferRemembered = false, fallback?: string, index?: PickerPreferenceIndex): string | undefined {
  const variants = modelVariants(entry);
  if (variants.length === 0) return undefined;
  const valid = (v?: string) => v && variants.includes(v) ? v : undefined;
  if (preferRemembered) {
    let remembered = valid(entry.variant);
    if (!remembered) {
      if (index) {
        const k = fastModelKey(entry.providerID, entry.modelID);
        remembered = valid(index.favoriteVariants.get(k)) || valid(index.recentVariants.get(k));
      } else {
        remembered = valid(modelRefs(preferences.favoriteModels).find(r => sameModel(r, entry))?.variant) || valid(modelRefs(preferences.recentModels).find(r => sameModel(r, entry))?.variant);
      }
    }
    if (remembered) return remembered;
  }
  return sameModel(entry, selected) ? valid(selected.variant) : valid(fallback);
}
export const modelPickerVariantOptions = (entry: PickerModel, full = false): string[] => { const opts = ['', ...orderModelVariants(modelVariants(entry))]; return full ? opts : opts.slice(0, 8); };
export const variantLabel = (variant: string | undefined, defaultLabel: string) => variant?.trim() ? variant.trim().charAt(0).toUpperCase() + variant.trim().slice(1) : defaultLabel;
/** Compact model controls show only explicit non-default effort. */
export const compactVariantLabel = (variant?: string) => { const v = variant?.trim(); return v && v.toLowerCase() !== 'default' ? variantLabel(v, '') : ''; };

export function preferenceUpdate(preferences: Row, action: 'favorite' | 'recent', entry: ModelRef): Row {
  const favorites = modelRefs(preferences.favoriteModels);
  if (action === 'favorite') return { favoriteModels: favorites.some(r => sameModel(r, entry)) ? favorites.filter(r => !sameModel(r, entry)) : [entry, ...favorites].slice(0, 64) };
  const recentModels = [entry, ...modelRefs(preferences.recentModels).filter(r => !sameModel(r, entry))].slice(0, 5), idx = favorites.findIndex(r => sameModel(r, entry));
  return idx < 0 || favorites[idx].variant === entry.variant ? { recentModels } : { recentModels, favoriteModels: favorites.map((r, i) => i === idx ? entry : r) };
}

export function modelCapabilities(model: Row): { icon: 'tools' | 'brain-ai-3' | 'text' | 'file-image' | 'file-pdf' | 'file-video' | 'file-music'; label: 'capability.toolCalling' | 'capability.reasoning' | 'modality.text' | 'modality.image' | 'modality.pdf' | 'modality.video' | 'modality.audio' }[] {
  const c = record(model.capabilities), input = record(c.input), output = record(c.output);
  return [
    ...(c.toolcall === true ? [{ icon: 'tools' as const, label: 'capability.toolCalling' as const }] : []),
    ...(c.reasoning === true ? [{ icon: 'brain-ai-3' as const, label: 'capability.reasoning' as const }] : []),
    ...([['text', 'text'], ['image', 'file-image'], ['video', 'file-video'], ['audio', 'file-music'], ['pdf', 'file-pdf']] as const).filter(([m]) => input[m] === true || output[m] === true).map(([m, icon]) => ({ icon, label: `modality.${m}` as const })),
  ];
}

export function contextLabel(model: Row, language = 'en'): string {
  const ctx = record(model.limit).context;
  if (typeof ctx !== 'number' || !Number.isFinite(ctx) || ctx <= 0) return '';
  if (/^zh/.test(language)) { const trad = /TW|HK|Hant/.test(language); return `${ctx >= 1e8 ? `${Math.round(ctx / 1e7) / 10}${trad ? '億' : '亿'}` : ctx >= 1e4 ? `${Math.round(ctx / 1e3) / 10}${trad ? '萬' : '万'}` : ctx} ctx`; }
  return `${ctx >= 1e6 ? `${Math.round(ctx / 1e5) / 10}M` : ctx >= 1e3 ? `${Math.round(ctx / 100) / 10}k` : ctx} ctx`;
}
