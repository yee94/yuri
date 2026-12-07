import { record, text, type Row } from './model';
import { pickerModels, modelVariants, type PickerModel } from './chat-models-helpers';
import { settingsObject, settingsRows, type SettingsRequest, readSettingsCollection } from './settings-protocol';

/** Product prompt snapshots; tests compare these with the Web owner, never import its React runtime. */
export const settingsSummaryDefaults = {
  summaryCommitPrompt: 'You are generating a Conventional Commits subject line from the diffs of the selected files.',
  summarySessionTitlePrompt: [
    'You are a title generator. Output ONLY a thread title.', 'Name the main subject of the work.',
    'Keep that subject across follow-ups, polish, commit, push, tidy, and review.', 'Switch only when the user clearly starts a different topic.',
    'One line, no explanation.', 'Hard limit: never exceed 6 CJK characters (or 6 words for English). No modifiers. No verbs.',
    'Use the language of the user messages.', 'Keep technical terms, numbers, filenames, and HTTP codes exact.',
    'Never include tool names, summarizing, or generating.', 'Always output a meaningful title.',
  ].join('\n'),
};
export const settingsSummaryPrompts = (value: Row): typeof settingsSummaryDefaults => ({
  summaryCommitPrompt: typeof value.summaryCommitPrompt === 'string' ? value.summaryCommitPrompt : settingsSummaryDefaults.summaryCommitPrompt,
  summarySessionTitlePrompt: typeof value.summarySessionTitlePrompt === 'string' ? value.summarySessionTitlePrompt : settingsSummaryDefaults.summarySessionTitlePrompt,
});
export const settingsModelValue = (entry: PickerModel) => `${entry.providerID}/${entry.modelID}`;
export function settingsCatalogModels(providers: Row[], preferences: Row): PickerModel[] {
  if (preferences.hiddenModels !== undefined && settingsRows(preferences.hiddenModels).some(i => !text(i.providerID) || !text(i.modelID))) throw new Error('Invalid hidden model preference');
  if (preferences.providerOrder !== undefined && (!Array.isArray(preferences.providerOrder) || preferences.providerOrder.some(i => typeof i !== 'string'))) throw new Error('Invalid provider order');
  return pickerModels(providers.map(provider => {
    if (!text(provider.id)) throw new Error('Invalid provider identity');
    return { ...provider, models: Object.fromEntries(Object.entries(settingsObject(provider.models)).map(([id, v]) => { const m = settingsObject(v); return [id, { ...m, id: text(m.id) || id }]; })) };
  }), preferences);
}
export function settingsDefaultModelPatch(value: string, models: PickerModel[], summary = false): Row {
  const selected = models.find(m => settingsModelValue(m) === value);
  if (value && !selected) throw new Error('Selected model is not in the authoritative catalog');
  return summary ? { summaryModelMode: 'provider', summaryProviderID: selected?.providerID || '', summaryModelID: selected?.modelID || '' } : { defaultModel: value, defaultVariant: '' };
}
export function settingsDefaultVariantPatch(model: string, variant: string, models: PickerModel[]): Row {
  const entry = models.find(i => settingsModelValue(i) === model);
  if (variant && (!entry || !modelVariants(entry).includes(variant))) throw new Error('Selected variant is not supported by this model');
  return { defaultVariant: variant };
}
/** Same visibility contract as Web filterVisibleAgents, including visible subagents. */
export const settingsVisibleAgents = (value: unknown): Row[] =>
  settingsRows(Array.isArray(value) ? value : settingsObject(value).data).filter(a => text(a.name) && a.hidden !== true && record(a.options).hidden !== true);
export const readSettingsModels = async (send: SettingsRequest, preferences: Row, directory?: string) =>
  settingsCatalogModels(await readSettingsCollection(send, 'providers', directory), preferences);
