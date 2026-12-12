import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = new Map<string, string>();
const storageApi = {
  getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
  removeItem: vi.fn(async (key: string) => { storage.delete(key); }),
};

vi.mock('nsh', () => ({
  signal: <T>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, { set: (next: T) => { value = next; } });
  },
  Storage: storageApi,
}));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  storage.clear();
  storageApi.getItem.mockClear();
  storageApi.setItem.mockClear();
  storageApi.removeItem.mockClear();
});

describe('catalog persistence and stable scope', () => {
  it('stableCatalogScope excludes foreground leases and separates hosts, authorizations and remote targets', async () => {
    const { stableCatalogScope } = await import('./catalog-persistence');
    const a1 = stableCatalogScope({ id: 'host-1', authorizationID: 'auth-1' });
    const a2 = stableCatalogScope({ id: 'host-1', authorizationID: 'auth-1' });
    const otherAuth = stableCatalogScope({ id: 'host-1', authorizationID: 'auth-2' });
    const otherHost = stableCatalogScope({ id: 'host-2', authorizationID: 'auth-1' });
    const remoteA = stableCatalogScope({ id: 'host-1', authorizationID: 'auth-1' }, { hubId: 'hub', hostId: 'r1', instanceId: 'i1' });
    const remoteB = stableCatalogScope({ id: 'host-1', authorizationID: 'auth-1' }, { hubId: 'hub', hostId: 'r2', instanceId: 'i1' });

    expect(a1).toBeTruthy();
    expect(a1).toBe(a2);
    expect(a1).not.toBe(otherAuth);
    expect(a1).not.toBe(otherHost);
    expect(a1).not.toBe(remoteA);
    expect(remoteA).not.toBe(remoteB);
  });

  it('persists compact providers, agents, preferences and session selections and hydrates them into memory on cold start', async () => {
    const firstPersistence = await import('./catalog-persistence');
    const scope = firstPersistence.stableCatalogScope({ id: 'host-1', authorizationID: 'auth-1' })!;
    const selectionKey = JSON.stringify([scope, '/repo', 'session-selection', 'ses-1']);

    firstPersistence.persistCatalogProviders(scope, '/repo', [{
      id: 'openai',
      name: 'OpenAI',
      secretToken: 'never-persisted',
      models: {
        'gpt-5': {
          id: 'gpt-5',
          name: 'GPT-5',
          time: { released: 0, other: 123 },
          limit: { context: 128000, output: 16384 },
          capabilities: { toolcall: true, reasoning: true, input: { text: true, image: true } },
          variants: { high: { hugeBlob: 'dropped' }, low: {} },
          unneeded: 'dropped',
        },
        'gpt-6': {
          id: 'gpt-6',
          name: 'GPT-6',
          capabilities: { tools: true, reasoning: true, input: ['text', 'image'], output: ['text'] },
          cost: [{ input: 2, output: 10 }],
          variants: [{ id: 'low', settings: { secret: 'dropped' } }, { id: 'high' }],
        },
      },
    }]);
    firstPersistence.persistCatalogAgents(scope, '/repo', [{ name: 'build', mode: 'primary', description: 'Build' }]);
    firstPersistence.persistCatalogPreferences(scope, { favoriteModels: [{ providerID: 'openai', modelID: 'gpt-5' }], apiKey: 'secret-dropped' });
    firstPersistence.persistSessionSelection(scope, selectionKey, { id: 'ses-1', agent: 'build', model: { providerID: 'openai', id: 'gpt-5', variant: 'high' } });

    await vi.advanceTimersByTimeAsync(200);
    expect(storageApi.setItem).toHaveBeenCalledTimes(1);
    const savedRaw = [...storage.values()][0]!;
    expect(savedRaw).not.toContain('never-persisted');
    expect(savedRaw).not.toContain('secret-dropped');
    expect(savedRaw).not.toContain('hugeBlob');

    // Simulate cold app restart with fresh modules and empty in-memory nativeCatalogCache.
    vi.resetModules();
    const coldCache = await import('./catalog-cache');
    const coldPersistence = await import('./catalog-persistence');
    const coldSelection = await import('./new-session-selection');

    expect(coldSelection.peekNewSessionProviders('/repo', scope)).toEqual([]);
    const beforeRev = coldPersistence.catalogHydrationRevision();
    await coldPersistence.hydratePersistedCatalog({ id: 'host-1', authorizationID: 'auth-1' });

    expect(coldPersistence.catalogHydrationRevision()).toBe(beforeRev + 1);
    expect(coldSelection.peekNewSessionProviders('/repo', scope)).toEqual([{
      id: 'openai',
      name: 'OpenAI',
      models: {
        'gpt-5': {
          id: 'gpt-5',
          name: 'GPT-5',
          time: { released: 0 },
          limit: { context: 128000, output: 16384 },
          capabilities: { toolcall: true, reasoning: true, input: { text: true, image: true } },
          variants: { high: {}, low: {} },
        },
        'gpt-6': {
          id: 'gpt-6',
          name: 'GPT-6',
          capabilities: { toolcall: true, reasoning: true, input: { text: true, image: true }, output: { text: true } },
          cost: { input: 2, output: 10 },
          variants: { low: {}, high: {} },
        },
      },
    }]);
    expect(coldCache.nativeCatalogCache.peek(JSON.stringify([scope, '/repo', 'agents']))).toEqual([{ name: 'build', mode: 'primary', description: 'Build' }]);
    expect(coldCache.nativeCatalogCache.peek(JSON.stringify([scope, null, 'preferences']))).toEqual({ favoriteModels: [{ providerID: 'openai', modelID: 'gpt-5' }] });
    expect(coldCache.nativeCatalogCache.peek(selectionKey)).toEqual({ id: 'ses-1', agent: 'build', model: { providerID: 'openai', id: 'gpt-5', variant: 'high' } });
  });

  it('hydration never overwrites fresher in-memory catalog entries', async () => {
    const first = await import('./catalog-persistence');
    const scope = first.stableCatalogScope({ id: 'host-1', authorizationID: 'auth-1' })!;
    first.persistCatalogPreferences(scope, { defaultModel: 'stale-model' });
    await vi.advanceTimersByTimeAsync(200);

    vi.resetModules();
    const { nativeCatalogCache } = await import('./catalog-cache');
    const persistence = await import('./catalog-persistence');
    const prefKey = JSON.stringify([scope, null, 'preferences']);
    nativeCatalogCache.write(prefKey, { defaultModel: 'fresh-model' });

    await persistence.hydratePersistedCatalog({ id: 'host-1', authorizationID: 'auth-1' });
    expect(nativeCatalogCache.peek(prefKey)).toEqual({ defaultModel: 'fresh-model' });
  });

  it('retirePersistedCatalogAuthorization removes persisted disk data for that authorization', async () => {
    const persistence = await import('./catalog-persistence');
    const scope = persistence.stableCatalogScope({ id: 'host-1', authorizationID: 'auth-1' })!;
    persistence.persistCatalogAgents(scope, '/repo', [{ name: 'build', mode: 'primary' }]);
    await vi.advanceTimersByTimeAsync(200);
    expect(storage.size).toBe(1);

    await persistence.retirePersistedCatalogAuthorization('host-1', 'auth-1');
    expect(storage.size).toBe(0);
    expect(storageApi.removeItem).toHaveBeenCalledTimes(1);
  });
});
