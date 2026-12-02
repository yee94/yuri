import { list, record, text, type Row } from './model';
import { getModelDisplayName } from '../ui/src/lib/modelDisplay';
import { orderModelVariants } from '../ui/src/lib/modelVariantOrder';
import { buildModelSearchText, matchesModelSearch, scoreModelSearch } from '../ui/src/lib/search/modelSearch';

export type ModelRef = { providerID: string; modelID: string; variant?: string };
export type PickerModel = ModelRef & { provider: Row; model: Row };
/** NSH Sheet includes the home-indicator region; Web's 72dvh uses app content. */
export const pickerSheetHeight = (windowHeight: number, insets: { top: number; bottom: number }, expanded = false) => Math.max(0, windowHeight - insets.top - insets.bottom) * (expanded ? 0.98 : 0.72) + insets.bottom;
export function pickerPreferences(value: unknown): Row | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = record(value);
  if (row.ok === false || row.success === false) return undefined;
  if (['favoriteModels', 'recentModels', 'hiddenModels', 'providerOrder'].some(key => row[key] !== undefined && !Array.isArray(row[key]))) return undefined;
  return row;
}
export function modelRefs(value: unknown): ModelRef[] {
  return list(value).filter(row => text(row.providerID) && text(row.modelID)).map(row => ({ providerID: text(row.providerID), modelID: text(row.modelID), ...(text(row.variant) ? { variant: text(row.variant) } : {}) }));
}
export const sameModel = (a: ModelRef, b: ModelRef) => a.providerID === b.providerID && a.modelID === b.modelID;
export const modelKey = (entry: ModelRef) => JSON.stringify([entry.providerID, entry.modelID]);
export const modelLabel = (entry: PickerModel) => getModelDisplayName(entry.model, entry.modelID, { maxLength: 40 });
export const modelSearchText = (entry: PickerModel) => buildModelSearchText({
  providerName: text(entry.provider.name),
  providerID: entry.providerID,
  modelName: modelLabel(entry),
  modelID: entry.modelID,
});
export const modelMatches = (entry: PickerModel, query: string) => matchesModelSearch(modelSearchText(entry), query);
export function liftSelectedProvider<T extends { providerID: string }>(providers: readonly T[], selectedProviderID: string | undefined): T[] {
  const result = [...providers];
  if (!selectedProviderID) return result;
  const index = result.findIndex(provider => provider.providerID === selectedProviderID);
  if (index <= 0) return result;
  const [selected] = result.splice(index, 1);
  return [selected, ...result];
}
export function rankPickerSearchEntries(entries: readonly PickerModel[], query: string, preferences: Row, selectedModel?: ModelRef | null): PickerModel[] {
  const recencyRanks = new Map<string, number>();
  const recentModels = modelRefs(preferences.recentModels);
  const favoriteModels = modelRefs(preferences.favoriteModels);
  const usageOrder = selectedModel && selectedModel.providerID && selectedModel.modelID ? [selectedModel, ...recentModels] : recentModels;
  usageOrder.forEach((ref, index) => {
    const key = modelKey(ref);
    if (!recencyRanks.has(key)) recencyRanks.set(key, index);
  });
  const favoriteKeys = new Set(favoriteModels.map(modelKey));
  const rememberedVariants = new Map<string, string>();
  for (const ref of [...recentModels, ...favoriteModels]) {
    if (ref.variant !== undefined) rememberedVariants.set(modelKey(ref), ref.variant);
  }
  const ranked: Array<{ entry: PickerModel; score: number }> = [];
  for (const entry of entries) {
    const key = modelKey(entry);
    const score = scoreModelSearch(modelLabel(entry), text(entry.provider.name) || entry.providerID, query, {
      recencyRank: recencyRanks.get(key),
      favorite: favoriteKeys.has(key),
      selectedProvider: selectedModel?.providerID === entry.providerID,
      searchText: modelSearchText(entry),
    });
    if (score <= 0) continue;
    const variant = rememberedVariants.get(key);
    ranked.push({ entry: variant === undefined ? entry : { ...entry, variant }, score });
  }
  return ranked.sort((a, b) => b.score - a.score).map(item => item.entry);
}
export function rankedPickerGroups(entries: readonly PickerModel[], query: string, preferences: Row, selectedModel?: ModelRef | null) {
  const trimmed = query.trim();
  const ordered = trimmed ? rankPickerSearchEntries(entries, query, preferences, selectedModel) : entries;
  const grouped = new Map<string, { providerID: string; provider: Row; entries: PickerModel[] }>();
  for (const entry of ordered) {
    const existing = grouped.get(entry.providerID);
    if (existing) existing.entries.push(entry);
    else grouped.set(entry.providerID, { providerID: entry.providerID, provider: entry.provider, entries: [entry] });
  }
  const groups = [...grouped.values()];
  return trimmed ? groups : liftSelectedProvider(groups, selectedModel?.providerID);
}
export function pickerModels(providers: Row[], preferences: Row): PickerModel[] {
  const hidden = modelRefs(preferences.hiddenModels);
  const order = Array.isArray(preferences.providerOrder) ? preferences.providerOrder : [];
  return [...providers].filter(provider => text(provider.id).trim() !== 'opencode').sort((a, b) => {
    const rank = (provider: Row) => { const index = order.indexOf(provider.id); return index < 0 ? order.length : index; };
    return rank(a) - rank(b);
  }).flatMap(provider => Object.values(record(provider.models)).map(record)
    .filter(model => text(model.id) && model.hidden !== true && !hidden.some(ref => sameModel(ref, { providerID: text(provider.id), modelID: text(model.id) })))
    .map(model => ({ provider, model, providerID: text(provider.id), modelID: text(model.id) })));
}
export function pickerLists(entries: PickerModel[], preferences: Row, selected: ModelRef) {
  const resolve = (refs: ModelRef[]) => refs.flatMap(ref => {
    const entry = entries.find(item => sameModel(item, ref));
    return entry ? [{ ...entry, ...ref }] : [];
  });
  const favorites = resolve(modelRefs(preferences.favoriteModels));
  const recents = resolve(modelRefs(preferences.recentModels)).filter(entry => !favorites.some(fav => sameModel(fav, entry)));
  if (!favorites.some(entry => sameModel(entry, selected))) {
    const current = recents.find(entry => sameModel(entry, selected)) || entries.find(entry => sameModel(entry, selected));
    if (current) return { favorites, recents: [current, ...recents.filter(entry => !sameModel(entry, selected))] };
  }
  return { favorites, recents };
}
export type PickerRow = { key: string; section: 'favorite' | 'recent' | 'provider' | 'search'; providerID?: string; title?: string; entry?: PickerModel };
export const pickerModelRows = (section: PickerRow['section'], entries: readonly PickerModel[]): PickerRow[] =>
  entries.map(entry => ({ key: `${section}:${modelKey(entry)}`, section, providerID: entry.providerID, entry }));
/** Headings and models share one list, so every section reuses the same recycled cells. */
export function pickerBrowseRows(lists: ReturnType<typeof pickerLists>, groups: ReturnType<typeof rankedPickerGroups>, titles: { favorites: string; recents: string }): PickerRow[] {
  const rows: PickerRow[] = [];
  if (lists.favorites.length) rows.push({ key: 'heading:favorite', section: 'favorite', title: titles.favorites }, ...pickerModelRows('favorite', lists.favorites));
  if (lists.recents.length) rows.push({ key: 'heading:recent', section: 'recent', title: titles.recents }, ...pickerModelRows('recent', lists.recents));
  for (const group of groups) rows.push({ key: `heading:provider:${group.providerID}`, section: 'provider', providerID: group.providerID, title: text(group.provider.name) || group.providerID }, ...pickerModelRows('provider', group.entries));
  return rows;
}
export const modelVariants = (entry: PickerModel) => Object.keys(record(entry.model.variants));
export function resolvedVariant(entry: PickerModel, selected: ModelRef, preferences: Row, preferRemembered = false, fallback?: string): string | undefined {
  const valid = (value: string | undefined) => value && modelVariants(entry).includes(value) ? value : undefined;
  const remembered = valid(entry.variant) || valid(modelRefs(preferences.favoriteModels).find(ref => sameModel(ref, entry))?.variant) || valid(modelRefs(preferences.recentModels).find(ref => sameModel(ref, entry))?.variant);
  if (preferRemembered && remembered) return remembered;
  return sameModel(entry, selected) ? valid(selected.variant) : valid(fallback);
}
export function modelPickerVariantOptions(entry: PickerModel, full = false): string[] {
  const options = ['', ...orderModelVariants(modelVariants(entry))];
  return full ? options : options.slice(0, 8);
}
export const variantLabel = (variant: string | undefined, defaultLabel: string) => variant?.trim() ? variant.trim().charAt(0).toUpperCase() + variant.trim().slice(1) : defaultLabel;

/** Compact model controls show only explicit non-default effort. */
export function compactVariantLabel(variant?: string) {
  const value = variant?.trim();
  return value && value.toLowerCase() !== 'default' ? variantLabel(value, '') : '';
}
export function preferenceUpdate(preferences: Row, action: 'favorite' | 'recent', entry: ModelRef): Row {
  if (action === 'favorite') {
    const favorites = modelRefs(preferences.favoriteModels);
    return { favoriteModels: favorites.some(ref => sameModel(ref, entry)) ? favorites.filter(ref => !sameModel(ref, entry)) : [entry, ...favorites].slice(0, 64) };
  }
  const recentModels = [entry, ...modelRefs(preferences.recentModels).filter(ref => !sameModel(ref, entry))].slice(0, 5);
  const favorites = modelRefs(preferences.favoriteModels);
  const favoriteIndex = favorites.findIndex(ref => sameModel(ref, entry));
  if (favoriteIndex < 0 || favorites[favoriteIndex].variant === entry.variant) return { recentModels };
  return { recentModels, favoriteModels: favorites.map((ref, index) => index === favoriteIndex ? entry : ref) };
}
export function modelCapabilities(model: Row): { icon: 'tools' | 'brain-ai-3' | 'text' | 'file-image' | 'file-pdf' | 'file-video' | 'file-music'; label: 'capability.toolCalling' | 'capability.reasoning' | 'modality.text' | 'modality.image' | 'modality.pdf' | 'modality.video' | 'modality.audio' }[] {
  const capabilities = record(model.capabilities), input = record(capabilities.input), output = record(capabilities.output);
  const result: ReturnType<typeof modelCapabilities> = [];
  if (capabilities.toolcall === true) result.push({ icon: 'tools', label: 'capability.toolCalling' });
  if (capabilities.reasoning === true) result.push({ icon: 'brain-ai-3', label: 'capability.reasoning' });
  for (const [modality, icon] of [['text', 'text'], ['image', 'file-image'], ['video', 'file-video'], ['audio', 'file-music'], ['pdf', 'file-pdf']] as const) {
    if (input[modality] === true || output[modality] === true) result.push({ icon, label: `modality.${modality}` });
  }
  return result;
}
export function contextLabel(model: Row, language = 'en'): string {
  const context = record(model.limit).context;
  if (typeof context !== 'number' || !Number.isFinite(context) || context <= 0) return '';
  if (/^zh/.test(language)) {
    const traditional = /TW|HK|Hant/.test(language);
    return `${context >= 100_000_000 ? `${Math.round(context / 10_000_000) / 10}${traditional ? '億' : '亿'}` : context >= 10_000 ? `${Math.round(context / 1000) / 10}${traditional ? '萬' : '万'}` : context} ctx`;
  }
  return `${context >= 1_000_000 ? `${Math.round(context / 100_000) / 10}M` : context >= 1000 ? `${Math.round(context / 100) / 10}k` : context} ctx`;
}
