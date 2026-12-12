import { describe, expect, test } from 'vitest';
import { compactVariantLabel, contextLabel, createPickerPreferenceIndex, formatModelCost, hasModelDetailMetadata, isFavoriteModel, liftSelectedProvider, modelCapabilities, modelCost, modelLabel, modelMatches, modelPickerVariantOptions, modelRefs, modelTooltipCapabilities, modelVariants, pickerLists, pickerModels, pickerPreferences, pickerSheetHeight, preferenceUpdate, rankPickerSearchEntries, rankedPickerGroups, resolvedVariant, variantLabel } from './chat-models-helpers';

test('compact model controls omit default effort without hiding explicit levels', () => {
  for (const variant of [undefined, '', 'default', ' Default ']) expect(compactVariantLabel(variant)).toBe('');
  expect(compactVariantLabel('high')).toBe('High');
  expect(compactVariantLabel('0.5')).toBe('0.5');
  expect(variantLabel(undefined, 'Default')).toBe('Default');
});

const providers = [
  { id: 'p', name: 'Provider', models: {
    a: { id: 'a', name: 'GPT-6.1 Sol', variants: { low: {}, high: {} } },
    b: { id: 'b', name: 'DeepSeek-V4-Flash' },
    hidden: { id: 'hidden', name: 'Never show', hidden: true },
  } },
  { id: 'q', name: 'Other', models: { a: { id: 'a', name: 'Other model' } } },
];

describe('native model picker mirrors Web catalog/preferences contracts', () => {
  test('restores release order after dictionary reordering and pairs Fast only at equal weight', () => {
    const model = (id: string, released: number) => ({ id, time: { released } });
    const models = { z: { id: 'z' }, f: model('a-fast', 3), b: model('b', 3), a: model('a', 3), c: model('c', 5), d: model('d', NaN) };
    const ids = () => pickerModels([{ id: 'p', models }], {}).map(m => m.modelID);
    expect(ids()).toEqual(['c', 'b', 'a', 'a-fast', 'z', 'd']);
    models.f.time.released = 6;
    expect(ids()).toEqual(['a-fast', 'c', 'b', 'a', 'z', 'd']);
  });
  test('sheet is 72% of app content plus the home safe area, in portrait and after rotation', () => {
    expect(pickerSheetHeight(874, { top: 62, bottom: 34 })).toBeCloseTo(594.16);
    expect(pickerSheetHeight(402, { top: 0, bottom: 21 })).toBeCloseTo(295.32);
    expect(pickerSheetHeight(778, { top: 0, bottom: 0 })).toBeCloseTo(560.16);
    expect(pickerSheetHeight(1200, { top: 24, bottom: 20 })).toBeCloseTo(852.32);
  });
  test('provider groups follow actual visible catalog and saved order, not the selected Provider or screenshot', () => {
    const catalog = [...providers, { id: 'empty', name: 'Empty', models: {} }, { id: 'masked', name: 'Hidden provider', models: { x: { id: 'x' } } }];
    const preferences = { providerOrder: ['q', 'p'], hiddenModels: [{ providerID: 'masked', modelID: 'x' }] };
    const entries = pickerModels(catalog, preferences);
    expect([...new Set(entries.map(entry => entry.providerID))]).toEqual(['q', 'p']);
    expect([...new Set(entries.filter(entry => modelMatches(entry, 'provider')).map(entry => entry.providerID))]).toEqual(['p']);
  });
  test('malformed or failed preferences never become authoritative empty settings', () => {
    for (const value of [null, false, 1, [], { ok: false }, { success: false }, { hiddenModels: {} }, { recentModels: 'invalid' }]) expect(pickerPreferences(value)).toBeUndefined();
    expect(pickerPreferences({ projects: [] })).toEqual({ projects: [] });
  });
  test('filters saved hidden models across every list without filtering same ID in another provider', () => {
    const preferences = { hiddenModels: [{ providerID: 'p', modelID: 'a' }], recentModels: [{ providerID: 'p', modelID: 'a' }], favoriteModels: [{ providerID: 'q', modelID: 'a' }] };
    const entries = pickerModels(providers, preferences);
    expect(entries.map(entry => [entry.providerID, entry.modelID])).toEqual([['p', 'b'], ['q', 'a']]);
    expect(pickerLists(entries, preferences, { providerID: 'p', modelID: 'a' }).recents).toEqual([]);
  });
  test('uses saved provider order and Web model display/search functions', () => {
    const entries = pickerModels(providers, { providerOrder: ['q'] });
    expect(entries[0].providerID).toBe('q');
    expect(modelLabel(entries[2])).toBe('DeepSeek V4 Flash');
    expect(modelMatches(entries[2], 'deepseek v4flash')).toBe(true);
    expect(modelMatches(entries[1], 'provider')).toBe(true);
  });
  test('recents preserve saved order/variants, remove favorites, and pin authoritative current like Web', () => {
    const preferences = { favoriteModels: [{ providerID: 'q', modelID: 'a' }], recentModels: [{ providerID: 'q', modelID: 'a' }, { providerID: 'p', modelID: 'b' }, { providerID: 'p', modelID: 'a', variant: 'high' }] };
    const lists = pickerLists(pickerModels(providers, preferences), preferences, { providerID: 'p', modelID: 'a' });
    expect(lists.favorites.map(entry => entry.providerID)).toEqual(['q']);
    expect(lists.recents.map(entry => [entry.modelID, entry.variant])).toEqual([['a', 'high'], ['b', undefined]]);
    expect(preferences.recentModels[0].providerID).toBe('q');
  });
  test('does not manufacture persisted recents from catalog', () => {
    const entries = pickerModels(providers, {});
    expect(pickerLists(entries, {}, { providerID: '', modelID: '' }).recents).toEqual([]);
    expect(pickerLists(entries, {}, { providerID: 'p', modelID: 'a' }).recents.map(entry => entry.modelID)).toEqual(['a']);
  });
  test('selected default remains authoritative; saved variants only apply when valid', () => {
    const entry = pickerModels(providers, {})[0];
    const preferences = { recentModels: [{ providerID: 'p', modelID: 'a', variant: 'high' }] };
    const current = { providerID: 'p', modelID: 'a' };
    expect(resolvedVariant(entry, current, preferences)).toBeUndefined();
    expect(resolvedVariant(entry, current, preferences, true)).toBe('high');
    expect(resolvedVariant({ ...entry, variant: 'expired' }, { ...current, variant: 'low' }, {})).toBe('low');
    expect(resolvedVariant({ ...entry, variant: 'expired' }, { providerID: 'q', modelID: 'a' }, {})).toBeUndefined();
  });
  test('ordinary provider rows never borrow favorites or recents; valid session/default fallback is distinct from remembered clicks', () => {
    const entry = pickerModels(providers, {})[0], other = { providerID: 'q', modelID: 'a' };
    const preferences = { favoriteModels: [{ providerID: 'p', modelID: 'a', variant: 'high' }] };
    expect(resolvedVariant(entry, other, preferences)).toBeUndefined();
    expect(resolvedVariant(entry, other, preferences, false, 'low')).toBe('low');
    expect(resolvedVariant(entry, other, preferences, true, 'low')).toBe('high');
    expect(resolvedVariant(entry, other, preferences, false, 'expired')).toBeUndefined();
    expect(resolvedVariant(entry, entry, preferences, false, 'low')).toBeUndefined();
  });
  test('inline options, labels and both snap heights match the mobile panel', () => {
    const variants = { high: {}, customZ: {}, low: {}, max: {}, medium: {}, ultra: {}, xhigh: {}, customA: {} };
    const entry = { ...pickerModels(providers, {})[0], model: { variants } };
    const inline = ['', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'customZ'];
    expect(modelPickerVariantOptions(entry)).toEqual(inline);
    expect(modelPickerVariantOptions(entry, true)).toEqual([...inline, 'customA']);
    expect(variantLabel(' high ', 'Default')).toBe('High'); expect(variantLabel('1024', 'Default')).toBe('1024');
    expect(variantLabel('', '默认')).toBe('默认');
    expect(pickerSheetHeight(874, { top: 62, bottom: 34 }, true)).toBeCloseTo(796.44);
  });
  test('favorite writes are a narrow patch preserving other entries/variants', () => {
    const preferences = { unrelated: 'keep', favoriteModels: [{ providerID: 'q', modelID: 'a', variant: 'low' }] };
    const entry = { providerID: 'p', modelID: 'a', variant: 'high' };
    const patch = preferenceUpdate(preferences, 'favorite', entry);
    expect(patch).toEqual({ favoriteModels: [entry, ...preferences.favoriteModels] });
    expect(preferenceUpdate(patch, 'favorite', entry)).toEqual({ favoriteModels: preferences.favoriteModels });
    expect(preferences.unrelated).toBe('keep');
  });
  test('recent writes are newest first, idempotent, and bounded to Web’s five entries', () => {
    const entries = Array.from({ length: 20 }, (_, index) => ({ providerID: 'p', modelID: String(index) }));
    const ref = { providerID: 'p', modelID: '8', variant: 'high' };
    const patch = preferenceUpdate({ recentModels: entries }, 'recent', ref);
    expect(modelRefs(patch.recentModels)).toHaveLength(5);
    expect(modelRefs(patch.recentModels)[0]).toEqual(ref);
    expect(preferenceUpdate(patch, 'recent', ref)).toEqual(patch);
  });
  test('selecting a favorite updates its variant in place without reordering favorites', () => {
    const first = { providerID: 'q', modelID: 'a', variant: 'low' };
    const selected = { providerID: 'p', modelID: 'a' };
    const preferences = { favoriteModels: [first, { ...selected, variant: 'high' }] };
    expect(preferenceUpdate(preferences, 'recent', selected)).toEqual({ recentModels: [selected], favoriteModels: [first, selected] });
  });
  test('only catalog capabilities are displayed, with duplicate modalities collapsed', () => {
    expect(modelCapabilities({ capabilities: { toolcall: true, reasoning: true, input: { image: true, pdf: true }, output: { image: true } } }).map(entry => entry.icon)).toEqual(['tools', 'brain-ai-3', 'file-image', 'file-pdf']);
    expect(modelCapabilities({})).toEqual([]);
    expect(contextLabel({ limit: { context: 400000 } })).toBe('400k ctx');
    expect(contextLabel({ limit: { context: 400000 } }, 'zh-CN')).toBe('40万 ctx');
    expect(contextLabel({ limit: { context: 400000 } }, 'zh-CN')).not.toMatch(/40\s+万/);
    expect(contextLabel({ limit: { context: 628000 } }, 'zh-CN')).toBe('62.8万 ctx');
    expect(contextLabel({ limit: { context: NaN } })).toBe('');
  });
  test('offers the sole built-in desktop catalog while respecting model visibility', () => {
    const builtIn = { id: 'opencode', models: { free: { id: 'free' }, hidden: { id: 'hidden', hidden: true } } };
    expect(pickerModels([builtIn], {}, true).map(entry => entry.modelID)).toEqual(['free']);
    expect(pickerModels([builtIn], {})).toEqual([]);
    expect(pickerModels([builtIn, ...providers], {}, true).some(entry => entry.providerID === 'opencode')).toBe(false);
  });
  test('filters blocked opencode provider while keeping opencode-go', () => {
    const catalog = [
      { id: 'opencode', name: 'OpenCode', models: { legacy: { id: 'legacy', name: 'Legacy' } } },
      { id: 'opencode-go', name: 'OpenCode Go', models: { flash: { id: 'flash', name: 'Go Flash' } } },
      ...providers,
    ];
    const entries = pickerModels(catalog, {});
    expect([...new Set(entries.map(entry => entry.providerID))]).toEqual(['opencode-go', 'p', 'q']);
  });
  test('liftSelectedProvider promotes selected provider without mutating input, and ranking scores multi-term/recency/favorites', () => {
    const catalog = [
      { id: 'vps%2Dus%2Fclaude', name: 'VPS US', models: { sonnet: { id: 'sonnet', name: 'Claude Sonnet 5.5', variants: { high: {}, low: {} } } } },
      { id: 'cursor', name: 'Cursor', models: { fast: { id: 'fast', name: 'MegaSonnetLite' }, exact: { id: 'exact', name: 'Sonnet' }, prefix: { id: 'prefix', name: 'Sonnet Pro' } } },
    ];
    const preferences = {
      favoriteModels: [{ providerID: 'vps%2Dus%2Fclaude', modelID: 'sonnet', variant: 'high' }],
      recentModels: [{ providerID: 'cursor', modelID: 'fast' }],
    };
    const entries = pickerModels(catalog, preferences);
    const lifted = liftSelectedProvider(rankedPickerGroups(entries, '', preferences, { providerID: 'cursor', modelID: 'exact' }), 'cursor');
    expect(lifted.map(group => group.providerID)).toEqual(['cursor', 'vps%2Dus%2Fclaude']);
    expect(modelMatches(entries[0], 'vpsus sonnet')).toBe(true);
    expect(modelMatches(entries[0], 'vps-us/claude sonnet')).toBe(true);
    const ranked = rankPickerSearchEntries(entries, 'sonnet', preferences, { providerID: 'other', modelID: 'none' });
    expect(ranked.map(item => `${item.providerID}:${item.modelID}`)).toEqual(['cursor:exact', 'cursor:fast', 'cursor:prefix', 'vps%2Dus%2Fclaude:sonnet']);
    expect(ranked[3].variant).toBe('high');
    const searchedGroups = rankedPickerGroups(entries, 'sonnet', preferences, null);
    expect(searchedGroups.map(group => group.providerID)).toEqual(['cursor', 'vps%2Dus%2Fclaude']);
  });
  test('createPickerPreferenceIndex resolves favorites and falls back from expired favorite variant to valid recent variant', () => {
    const entry = pickerModels(providers, {})[0]!;
    const other = { providerID: 'q', modelID: 'a' };
    const preferences = {
      favoriteModels: [{ providerID: 'p', modelID: 'a', variant: 'expired' }],
      recentModels: [{ providerID: 'p', modelID: 'a', variant: 'high' }],
    };
    const index = createPickerPreferenceIndex(preferences);
    expect(isFavoriteModel(entry, index)).toBe(true);
    expect(isFavoriteModel(other, index)).toBe(false);
    expect(resolvedVariant(entry, other, preferences, true, undefined, index)).toBe('high');
    expect(resolvedVariant(entry, other, preferences, false, 'low', index)).toBe('low');
    expect(modelVariants(entry)).toEqual(['low', 'high']);
  });
  test('pickerModels and pickerLists handle production-scale catalog with many hidden models accurately', () => {
    const largeProviders = Array.from({ length: 21 }, (_, pi) => {
      const id = `provider-${pi}`;
      const models = Object.fromEntries(
        Array.from({ length: 24 }, (_, mi) => {
          const mid = `model-${mi}`;
          return [mid, { id: mid, name: `Model ${pi}-${mi}`, variants: { low: {}, high: {} } }];
        }),
      );
      return { id, name: `Provider ${pi}`, models };
    });
    const hiddenModels = Array.from({ length: 120 }, (_, i) => ({
      providerID: `provider-${i % 21}`,
      modelID: `model-${Math.floor(i / 21)}`,
    }));
    const favoriteModels = Array.from({ length: 14 }, (_, i) => ({
      providerID: `provider-${i}`,
      modelID: 'model-20',
      variant: 'high',
    }));
    const recentModels = Array.from({ length: 5 }, (_, i) => ({
      providerID: `provider-${i}`,
      modelID: 'model-21',
    }));
    const preferences = { hiddenModels, favoriteModels, recentModels, providerOrder: ['provider-5', 'provider-2'] };
    const entries = pickerModels(largeProviders, preferences);
    expect(entries).toHaveLength(21 * 24 - 120);
    expect(entries[0]?.providerID).toBe('provider-5');
    const lists = pickerLists(entries, preferences, { providerID: 'provider-10', modelID: 'model-22' });
    expect(lists.favorites).toHaveLength(14);
    expect(lists.recents[0]).toMatchObject({ providerID: 'provider-10', modelID: 'model-22' });
  });
  test('modelVariants supports both OpenCode v2 { id }[] arrays and v1 record maps', () => {
    const v2Providers = [
      {
        id: 'chatgpt',
        name: 'ChatGPT',
        models: {
          sol: {
            id: 'sol',
            name: 'GPT-6.2 Sol',
            variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'default' }, { id: 'high' }],
          },
          strList: {
            id: 'strList',
            name: 'String Variants',
            variants: ['low', 'max', ''],
          },
        },
      },
    ];
    const entries = pickerModels(v2Providers, {});
    expect(modelVariants(entries[0]!)).toEqual(['low', 'medium', 'high']);
    expect(modelPickerVariantOptions(entries[0]!)).toEqual(['', 'low', 'medium', 'high']);
    expect(modelVariants(entries[1]!)).toEqual(['low', 'max']);
  });
  test('modelTooltipCapabilities, modelCost, and formatModelCost handle OpenCode v2 and v1 payloads', () => {
    const v2Model = {
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2 Sol',
      capabilities: { tools: true, reasoning: true, input: ['text', 'image', 'pdf'], output: ['text'] },
      cost: [{ tier: 'high', input: 4, output: 20 }, { input: 2, output: 10 }],
    };
    const v1Model = {
      id: 'legacy',
      name: 'Legacy',
      capabilities: { toolcall: true, input: { text: true, audio: true } },
      cost: { input: 0.5, output: 1.5 },
    };
    expect(modelCapabilities(v2Model).map(c => c.icon)).toEqual(['tools', 'brain-ai-3', 'text', 'file-image', 'file-pdf']);
    expect(modelTooltipCapabilities(v2Model).map(c => c.icon)).toEqual(['tools', 'brain-ai-3', 'file-image']);
    expect(modelTooltipCapabilities(v1Model).map(c => c.icon)).toEqual(['tools', 'file-music']);
    expect(modelCost(v2Model)).toEqual({ input: 2, output: 10 });
    expect(modelCost(v1Model)).toEqual({ input: 0.5, output: 1.5 });
    expect(formatModelCost(2, 'en-US')).toBe('$2.00');
    expect(formatModelCost(10, 'zh-CN')).toMatch(/US\$10\.00|\$10\.00/);
    expect(formatModelCost(undefined, 'zh-CN')).toBe('—');
    expect(hasModelDetailMetadata({ providerID: 'p', modelID: 'gpt-6.2-sol', provider: { id: 'p', name: 'ChatGPT' }, model: v2Model })).toBe(true);
  });
});
