import { describe, expect, it, vi } from 'vitest';
import { ScriptCallError, type ScriptCallContext } from '../contract.ts';
import { makeModelsHandlers } from './models.ts';

const ctx: ScriptCallContext = {
  runId: 'run_1',
  trigger: 'adhoc',
  caller: { kind: 'user' },
  task: null,
  signal: new AbortController().signal,
};

const catalog = {
  models: [
    { providerID: 'p1', modelID: 'm-a', name: 'A' },
    { providerID: 'p2', modelID: 'org/m-b', name: 'B' },
  ],
  providers: [{ id: 'p1', name: 'Provider One' }],
};

const make = (overrides: Partial<Parameters<typeof makeModelsHandlers>[0]> = {}) =>
  makeModelsHandlers({
    loadModels: vi.fn(async () => catalog),
    readModelPreferences: vi.fn(async () => ({
      defaultModel: { providerID: 'p1', modelID: 'm-a' },
      defaultVariant: 'high',
      favoriteModels: [
        { providerID: 'gone', modelID: 'x' },
        { providerID: 'p2', modelID: 'org/m-b' },
      ],
      recentModels: [],
    })),
    ...overrides,
  });

describe('models handlers', () => {
  it('lists connected models with preferences filtered to the catalog', async () => {
    const result = (await make()['models.list']!([], ctx)) as any;
    expect(result.models.map((m: any) => m.modelID)).toEqual(['m-a', 'org/m-b']);
    expect(result.models[0].providerName).toBe('Provider One');
    expect(result.preferences.defaultModel).toEqual({ providerID: 'p1', modelID: 'm-a', variant: 'high' });
    expect(result.preferences.favoriteModels).toEqual([{ providerID: 'p2', modelID: 'org/m-b' }]);
  });

  it('never applies local preferences to a remote target and rejects a malformed target', async () => {
    const readModelPreferences = vi.fn(async () => null);
    const handlers = make({ readModelPreferences });
    const target = { hubId: 'h', hostId: 'x', instanceId: 'i' };
    const result = (await handlers['models.list']!([{ target }], ctx)) as any;
    expect(readModelPreferences).not.toHaveBeenCalled();
    expect(result.preferences).toBeNull();
    await expect(handlers['models.list']!([{ target: { hubId: 'h' } }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['models.list']!([{ target: null }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
  });

  it('resolves @default and @favorite on a remote target from the remote preferences only', async () => {
    const readModelPreferences = vi.fn(async () => null);
    const readRemoteModelPreferences = vi.fn(async () => ({
      defaultModel: { providerID: 'p2', modelID: 'org/m-b' },
      defaultVariant: 'max',
      favoriteModels: [{ providerID: 'p1', modelID: 'm-a' }],
    }));
    const handlers = make({ readModelPreferences, readRemoteModelPreferences });
    const target = { hubId: 'h', hostId: 'x', instanceId: 'i' };
    expect(await handlers['models.pick']!([['@default'], { target }], ctx)).toEqual({
      providerID: 'p2',
      modelID: 'org/m-b',
      variant: 'max',
    });
    expect(await handlers['models.pick']!([['@favorite'], { target }], ctx)).toEqual({ providerID: 'p1', modelID: 'm-a' });
    expect(readRemoteModelPreferences).toHaveBeenCalledWith(target, ctx.signal);
    expect(readModelPreferences).not.toHaveBeenCalled();
  });

  it('fails closed when the remote preferences cannot be read', async () => {
    const readRemoteModelPreferences = vi.fn(async () => {
      throw Object.assign(new Error('offline'), { code: 'remote_unavailable' });
    });
    const handlers = make({ readRemoteModelPreferences });
    const target = { hubId: 'h', hostId: 'x', instanceId: 'i' };
    await expect(handlers['models.pick']!([['@default', 'p1/m-a'], { target }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
    await expect(handlers['models.list']!([{ target }], ctx)).rejects.toBeInstanceOf(ScriptCallError);
  });

  it('pick returns the first available candidate in order, splitting on the first slash', async () => {
    const handlers = make();
    expect(await handlers['models.pick']!([['nope/none', 'p2/org/m-b', 'p1/m-a']], ctx)).toEqual({
      providerID: 'p2',
      modelID: 'org/m-b',
    });
  });

  it('pick resolves @default and @favorite', async () => {
    const handlers = make();
    expect(await handlers['models.pick']!([['@default']], ctx)).toEqual({
      providerID: 'p1',
      modelID: 'm-a',
      variant: 'high',
    });
    expect(await handlers['models.pick']!([['@favorite']], ctx)).toEqual({ providerID: 'p2', modelID: 'org/m-b' });
  });

  it('pick throws model_unavailable listing what was tried', async () => {
    const error = await make()['models.pick']!([['x/y', '@missing-not-used'.replace('-not-used', '')]], ctx).catch((e) => e);
    // '@missing' is not a valid candidate form
    expect(error).toBeInstanceOf(ScriptCallError);
    const unavailable = await make()['models.pick']!([['x/y', 'z/w']], ctx).catch((e) => e);
    expect(unavailable.code).toBe('model_unavailable');
    expect(unavailable.message).toContain('x/y');
    expect(unavailable.message).toContain('z/w');
  });

  it('pick with no default or favorites available reports unavailable', async () => {
    const handlers = make({ readModelPreferences: vi.fn(async () => null) });
    const error = await handlers['models.pick']!([['@default', '@favorite']], ctx).catch((e) => e);
    expect(error.code).toBe('model_unavailable');
  });

  it('pick treats an unavailable catalog as model_unavailable and validates candidates', async () => {
    const handlers = make({ loadModels: vi.fn(async () => ({ models: [], catalogAvailable: false })) });
    expect(((await handlers['models.pick']!([['p1/m-a']], ctx).catch((e) => e)) as ScriptCallError).code).toBe(
      'model_unavailable',
    );
    const plain = make();
    expect(((await plain['models.pick']!([[]], ctx).catch((e) => e)) as ScriptCallError).code).toBe('validation_error');
    expect(((await plain['models.pick']!([[1]], ctx).catch((e) => e)) as ScriptCallError).code).toBe('validation_error');
  });

  it('match fuzzy-matches models by keywords, prefers closer names, supports fallback arrays and preferences', async () => {
    const richCatalog = {
      models: [
        { providerID: 'deepseek', modelID: 'deepseek-flash', name: 'DeepSeek V4.1 Flash 1017' },
        { providerID: 'magpie-group', modelID: 'auto-deepseek-flash', name: 'Auto Deepseek Flash' },
        { providerID: 'magpie-auto', modelID: 'auto-claude-sonnet-5', name: 'Claude Sonnet 5' },
        { providerID: 'magpie-auto', modelID: 'auto-claude-sonnet-5-1m', name: 'Claude-Sonnet-5-1M' },
        { providerID: 'openai', modelID: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
        { providerID: 'openai', modelID: 'gpt-6.3-astra-fast', name: 'GPT-6.3 Astra Fast' },
      ],
    };
    const handlers = make({
      loadModels: vi.fn(async () => richCatalog),
      readModelPreferences: vi.fn(async () => ({
        defaultModel: { providerID: 'openai', modelID: 'gpt-6.3-astra' },
        defaultVariant: 'high',
        favoriteModels: [],
      })),
    });

    expect(await handlers['models.match']!(['auto DeepSeek flash'], ctx)).toEqual({
      providerID: 'magpie-group',
      modelID: 'auto-deepseek-flash',
    });
    expect(await handlers['models.match']!(['deepseek flash'], ctx)).toEqual({
      providerID: 'deepseek',
      modelID: 'deepseek-flash',
    });
    expect(await handlers['models.match']!(['claude sonnet 5'], ctx)).toEqual({
      providerID: 'magpie-auto',
      modelID: 'auto-claude-sonnet-5',
    });
    expect(await handlers['models.match']!(['gpt 6.3 astra'], ctx)).toEqual({
      providerID: 'openai',
      modelID: 'gpt-6.3-astra',
      variant: 'high',
    });
    expect(await handlers['models.match']!([['nonexistent-xyz', 'auto deepseek flash']], ctx)).toEqual({
      providerID: 'magpie-group',
      modelID: 'auto-deepseek-flash',
    });

    const miss = await handlers['models.match']!(['no-such-model'], ctx).catch((e) => e);
    expect(miss).toBeInstanceOf(ScriptCallError);
    expect(miss.code).toBe('model_unavailable');

    const bad = await handlers['models.match']!(['   '], ctx).catch((e) => e);
    expect(bad).toBeInstanceOf(ScriptCallError);
    expect(bad.code).toBe('validation_error');
  });
});
