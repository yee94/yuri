import { describe, expect, it, vi } from 'vitest';
import type { Settings, SettingsStore } from '../config/settings-store.ts';
import type { LlmDelegate } from '../llm/index.ts';
import { clampPromptToModelLimit, createSmallModelService, resolveSmallModel, type SmallModelDeps } from './small-model.ts';

type Json = Record<string, any>;

const settingsOf = (saved: Settings): SettingsStore => ({
  read: async () => saved,
  persist: async () => saved,
});

const catalogOf = (...refs: string[]) => {
  const models = refs.map((ref) => {
    const [providerID, modelID] = ref.split('/') as [string, string];
    return { providerID, modelID };
  });
  return { connected: [...new Set(models.map((model) => model.providerID))], providers: [], models };
};

const setup = (saved: Settings = {}, overrides: Partial<SmallModelDeps> = {}, refs = ['anthropic/claude-sonnet', 'google/gemini-flash']) => {
  const calls: Array<{ input: Json; options?: Json }> = [];
  const llm: LlmDelegate = {
    catalog: async () => catalogOf(...refs),
    complete: async (input, _signal, options) => {
      calls.push({ input, options: options as Json });
      return { choices: [{ message: { content: ' done ' } }] };
    },
  };
  return { calls, service: createSmallModelService({ settings: settingsOf(saved), llm, ...overrides }) };
};

const custom = {
  summaryModelMode: 'custom',
  summaryCustomBaseURL: 'https://api.example.com/v1/',
  summaryCustomAPIToken: 'tok-very-secret',
  summaryCustomModelID: 'tiny',
};

const fetchOf = (reply: (url: string, init: RequestInit) => Response) => {
  const seen: Array<{ url: string; init: RequestInit; body: Json | null }> = [];
  const fetchImpl = (async (url: string | URL | Request, init: RequestInit = {}) => {
    seen.push({ url: String(url), init, body: init.body ? JSON.parse(String(init.body)) : null });
    return reply(String(url), init);
  }) as typeof fetch;
  return { seen, fetchImpl };
};

describe('summary AI', () => {
  it.each([
    ['commit', 'summaryCommitPrompt'],
    ['session-title', 'summarySessionTitlePrompt'],
  ])('prefers the saved %s prompt over the request system', async (purpose, key) => {
    const { service, calls } = setup({ [key]: 'saved prompt', summaryProviderID: 'p', summaryModelID: 'm' });
    const result = await service.generate({ prompt: 'hi', system: 'request system', purpose, maxOutputTokens: 64 });
    expect(calls[0]!.input).toEqual({
      model: 'p/m',
      messages: [{ role: 'system', content: 'saved prompt' }, { role: 'user', content: 'hi' }],
    });
    expect(calls[0]!.options).toEqual({ maxOutputTokens: 64 });
    expect(result).toEqual({ text: 'done', providerID: 'p', modelID: 'm', model: 'p/m', source: 'summary-provider' });
  });

  it('keeps the request system when no prompt is saved and ignores preferred models', async () => {
    const { service, calls } = setup({ summaryProviderID: 'p', summaryModelID: 'm' });
    await service.generate({ prompt: 'hi', system: 'request system', purpose: 'commit', preferredProviderID: 'x', preferredModelID: 'y' });
    expect(calls[0]!.input.model).toBe('p/m');
    expect(calls[0]!.input.messages[0]).toEqual({ role: 'system', content: 'request system' });
  });

  it('follows the OpenCode default model when none is saved', async () => {
    const fromCatalog = await setup().service.generate({ prompt: 'hi', purpose: 'commit' });
    expect(fromCatalog).toMatchObject({ model: 'anthropic/claude-sonnet', source: 'summary-default' });

    const defaultModel = vi.fn(async () => ({ providerID: 'openai', modelID: 'gpt' }));
    const fromHost = await setup({}, { defaultModel }).service.generate({ prompt: 'hi', purpose: 'commit', directory: '/repo' });
    expect(fromHost).toMatchObject({ model: 'openai/gpt', source: 'summary-default' });
    expect(defaultModel).toHaveBeenCalledWith('/repo', expect.any(AbortSignal));
  });

  it('answers 404 without any model and 502 when the default lookup fails', async () => {
    await expect(setup({}, {}, []).service.generate({ prompt: 'hi', purpose: 'commit' })).rejects.toMatchObject({ status: 404 });
    const broken = setup({}, { defaultModel: async () => { throw new Error('offline'); } });
    await expect(broken.service.generate({ prompt: 'hi', purpose: 'commit' })).rejects.toMatchObject({ status: 502 });
  });

  it('calls the custom API with a bounded request', async () => {
    const { seen, fetchImpl } = fetchOf(() => Response.json({ choices: [{ message: { content: [{ text: 'Ti' }, { text: 'tle' }] } }] }));
    const { service, calls } = setup(custom, { fetchImpl });
    const result = await service.generate({ prompt: 'hi', purpose: 'session-title' });
    expect(result).toEqual({ text: 'Title', providerID: 'custom', modelID: 'tiny', model: 'custom/tiny', source: 'summary-custom' });
    expect(seen[0]!.url).toBe('https://api.example.com/v1/chat/completions');
    expect(seen[0]!.body).toMatchObject({ model: 'tiny', max_tokens: 4000, stream: false });
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(calls).toHaveLength(0);
  });

  it('never leaks the token through custom API errors', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fetchImpl } = fetchOf(() => Response.json({ error: { message: 'bad key tok-very-secret' } }, { status: 401 }));
    const error = await setup(custom, { fetchImpl }).service.generate({ prompt: 'hi', purpose: 'commit' }).catch((cause) => cause);
    expect(error).toMatchObject({ status: 401 });
    expect(error.message).toContain('[REDACTED]');
    expect(JSON.stringify([error.message, log.mock.calls])).not.toContain('tok-very-secret');
    log.mockRestore();
  });

  it('rejects an incomplete custom configuration instead of switching providers', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { service, calls } = setup({ summaryModelMode: 'custom' });
    await expect(service.generate({ prompt: 'hi', purpose: 'commit' })).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
    log.mockRestore();
  });
});

describe('small model resolution', () => {
  const catalog = catalogOf('openai/gpt-nano', 'google/gemini-flash', 'anthropic/claude-sonnet', 'opencode/free-flash');
  const resolve = (input: Partial<Parameters<typeof resolveSmallModel>[0]> = {}) => resolveSmallModel({ catalog, ...input });

  it('ranks the settings override, the preferred provider, then the catalog', () => {
    expect(resolve({ settingsSmallModel: 'a/b', preferredProviderID: 'openai' })).toEqual({ providerID: 'a', modelID: 'b', source: 'settings' });
    expect(resolve({ preferredProviderID: 'openai', preferredModelID: 'big' })).toMatchObject({ modelID: 'gpt-nano', source: 'keyword-scan' });
    expect(resolve({ preferredProviderID: 'anthropic', preferredModelID: 'claude-sonnet' }))
      .toEqual({ providerID: 'anthropic', modelID: 'claude-sonnet', source: 'session-model' });
    expect(resolve()).toMatchObject({ providerID: 'google', modelID: 'gemini-flash' });
    expect(resolveSmallModel({ catalog: catalogOf('x/gemini-pro') })).toBeNull();
  });

  it('applies request model, then settings, and only honors the override when default is unchecked', async () => {
    const saved = { smallModelUseDefault: false, smallModelOverride: 'a/b', ...custom };
    const { service } = setup(saved);
    expect(await service.generate({ prompt: 'hi', model: 'r/q' })).toMatchObject({ model: 'r/q', source: 'request' });
    expect(await service.generate({ prompt: 'hi' })).toMatchObject({ model: 'a/b', source: 'settings' });
    expect(await setup({ smallModelOverride: 'a/b' }).service.generate({ prompt: 'hi' })).toMatchObject({ model: 'google/gemini-flash' });
  });

  it('can forbid switching away from the preferred provider', async () => {
    const { service } = setup();
    await expect(service.generate({ prompt: 'hi', preferredProviderID: 'missing', restrictToPreferredProvider: true }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('describes the model that would run', async () => {
    const { service } = setup();
    expect(await service.describe()).toMatchObject({ providerID: 'google', modelID: 'gemini-flash' });
    expect(await service.describe({ purpose: 'commit' })).toMatchObject({ modelID: 'claude-sonnet', source: 'summary-default' });
    expect(await setup(custom).service.describe({ purpose: 'commit' })).toEqual({ providerID: 'custom', modelID: 'tiny', source: 'summary-custom' });
    expect(await createSmallModelService({ settings: settingsOf({}) }).describe()).toBeNull();
  });
});

describe('input clamp', () => {
  it('truncates beyond the default window and reports it', async () => {
    const limit = (64_000 - 4_000) * 4;
    expect(clampPromptToModelLimit('a'.repeat(limit))).toEqual({ prompt: 'a'.repeat(limit), truncated: false });
    const { service, calls } = setup({ summaryProviderID: 'p', summaryModelID: 'm' });
    const result = await service.generate({ prompt: 'a'.repeat(limit + 10), purpose: 'commit' });
    expect(result.inputTruncated).toBe(true);
    expect(calls[0]!.input.messages[0].content).toHaveLength(limit + 1);
  });
});

describe('custom API settings tools', () => {
  it('falls back to saved values for the connection test and the model list', async () => {
    const { seen, fetchImpl } = fetchOf((url) => url.endsWith('/models')
      ? Response.json({ data: [{ id: 'one' }, { id: 'one' }, 'two'] })
      : Response.json({ choices: [] }));
    const { service } = setup(custom, { fetchImpl });
    expect(await service.test({ baseURL: '', apiToken: '' })).toEqual({ ok: true });
    expect(await service.listCustomModels({})).toEqual(['one', 'two']);
    expect(seen.map((call) => (call.init.headers as Json).Authorization)).toEqual(['Bearer tok-very-secret', 'Bearer tok-very-secret']);
    expect(seen[0]!.body).toMatchObject({ model: 'tiny', max_tokens: 1 });
  });

  it('classifies failures without echoing the token', async () => {
    const { fetchImpl } = fetchOf(() => new Response('no such tok-very-secret', { status: 404 }));
    const result = await setup(custom, { fetchImpl }).service.test({});
    expect(result).toMatchObject({ ok: false, code: 'model' });
    expect(JSON.stringify(result)).not.toContain('tok-very-secret');
    expect(await setup().service.test({})).toEqual({ ok: false, code: 'incomplete' });
    expect(await setup().service.listCustomModels({})).toEqual([]);
  });

  it('tests a provider selection through inference', async () => {
    expect(await setup().service.test({ mode: 'provider', providerID: 'p', modelID: 'm' })).toEqual({ ok: true });
    expect(await setup().service.test({ mode: 'provider', providerID: 'p' })).toMatchObject({ ok: false, code: 'model' });
  });
});
