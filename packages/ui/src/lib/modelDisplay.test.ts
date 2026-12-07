import { describe, expect, test } from 'bun:test';

import { getModelDisplayName, getProviderModelDisplayName, humanizeModelId } from './modelDisplay';

describe('modelDisplay', () => {
  test('prefers friendly model name over ids', () => {
    expect(getModelDisplayName({ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' })).toBe('Claude Sonnet 4.5');
  });

  test('falls back to a human-readable model id when name is missing', () => {
    expect(getModelDisplayName({ id: 'claude-sonnet-4-5' })).toBe('Claude Sonnet 4.5');
  });

  test('humanizes slug-style catalog names so message header and composer match', () => {
    // Provider catalogs often ship name === "DeepSeek-V4-Flash" while the id is
    // lowercase. Prefer the humanized id so both surfaces show the same label.
    expect(getModelDisplayName({ id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' })).toBe('DeepSeek V4 Flash');
    expect(getModelDisplayName({ id: 'deepseek-v4-flash' })).toBe('DeepSeek V4 Flash');
    expect(getProviderModelDisplayName(
      { models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' }] },
      'deepseek-v4-flash',
    )).toBe('DeepSeek V4 Flash');
    expect(getProviderModelDisplayName(undefined, 'deepseek-v4-flash')).toBe('DeepSeek V4 Flash');
  });

  test('humanizes slug-style names when only the name is available', () => {
    expect(getModelDisplayName({ name: 'DeepSeek-V4-Flash' })).toBe('DeepSeek V4 Flash');
  });

  test('prefers a slug-style catalog name over an id that carries a prefix', () => {
    // A catalog may pair a slug-style name with an id whose prefix is internal
    // routing or provider vocabulary. Reading the id would show "Auto …" and
    // split "v4.1" into "V4 1", neither of which is part of the model's name.
    expect(getModelDisplayName({
      id: 'group/auto-deepseek-v4-1-flash',
      name: 'Deepseek-V4.1-Flash',
    })).toBe('DeepSeek V4.1 Flash');
    // The id is still the source when a model has no name at all.
    expect(getModelDisplayName({ id: 'group/auto-kimi-k3' })).toBe('Auto Kimi K3');
  });

  test('keeps the CC prefix uppercase whether the label comes from the id or the catalog name', () => {
    // The id fallback renders before the provider catalog loads; it must already match the catalog name.
    expect(getProviderModelDisplayName(undefined, 'cc-claude-sonnet-5.5')).toBe('CC Claude Sonnet 5.5');
    expect(getModelDisplayName({ id: 'cc-claude-sonnet-5.5', name: 'CC Claude Sonnet 5.5' })).toBe('CC Claude Sonnet 5.5');
    expect(getModelDisplayName({ id: 'cc-claude-sonnet-5.5', name: 'CC-Claude-Sonnet-5.5' })).toBe('CC Claude Sonnet 5.5');
  });

  test('falls back to a human-readable explicit model id when provider data is unavailable', () => {
    expect(getProviderModelDisplayName(undefined, 'claude-sonnet-4-5')).toBe('Claude Sonnet 4.5');
  });

  test('uses fallback label only when no model id is available', () => {
    expect(getProviderModelDisplayName(undefined, undefined, { fallbackLabel: 'Select model' })).toBe('Select model');
  });

  test('supports provider model records and truncation', () => {
    const provider = {
      models: {
        'very-long-model-id': { id: 'very-long-model-id', name: 'Very Long Model Name' },
      },
    };

    expect(getProviderModelDisplayName(provider, 'very-long-model-id', { maxLength: 9 })).toBe('Very L...');
  });

  test('humanizes provider-prefixed model ids using common model catalog patterns', () => {
    expect(humanizeModelId('anthropic/claude-opus-4-7-fast')).toBe('Claude Opus 4.7 Fast');
    expect(humanizeModelId('google/gemini-3.1-flash-lite-preview')).toBe('Gemini 3.1 Flash Lite Preview');
    expect(humanizeModelId('meta-llama/llama-3.2-3b-instruct:free')).toBe('Llama 3.2 3B Instruct (free)');
    expect(humanizeModelId('openai/gpt-4o-mini-2024-07-18')).toBe('GPT-4o Mini (2024-07-18)');
    expect(humanizeModelId('openai/gpt-5.4-mini-fast')).toBe('GPT-5.4 Mini Fast');
    expect(humanizeModelId('qwen/qwen3-coder:free')).toBe('Qwen3 Coder (free)');
    expect(humanizeModelId('xai/grok-4-1-fast-non-reasoning')).toBe('Grok 4.1 Fast (Non-Reasoning)');
    expect(humanizeModelId('z-ai/glm-4.5-air')).toBe('GLM-4.5 Air');
  });

  test('humanizes alias and custom model ids without provider data', () => {
    expect(humanizeModelId('~openai/gpt-mini-latest')).toBe('GPT Mini Latest');
    expect(humanizeModelId('my-custom_provider/myAwesomeModel-v2-fast')).toBe('My Awesome Model V2 Fast');
  });
});
