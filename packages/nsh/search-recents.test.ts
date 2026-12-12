import { describe, expect, it, vi } from 'vitest';

vi.mock('nsh', () => ({
  signal: <T>(initial: T) => { let value = initial; const read = () => value; read.set = (next: T) => { value = next; }; return read; },
}));
vi.mock('./state', () => ({ app: { connection: () => null }, captureHostOperation: () => ({ current: () => false, request: async () => ({}) }) }));

const { RECENT_SEARCH_LIMIT, createRecentSearchStore, recentSearchesFrom, withRecentSearch, withoutRecentSearch } = await import('./search-recents');

function fakeHost(initial: unknown[] = []) {
  let stored: unknown[] = initial, current = true, failWrites = false;
  const request = vi.fn(async (path: string, method = 'GET', body?: unknown) => {
    expect(path).toBe('/api/config/settings');
    if (method === 'PUT') {
      if (failWrites) throw new Error('write failed');
      stored = (body as { recentSearches: unknown[] }).recentSearches;
    }
    return { data: { themeId: 'kept', recentSearches: stored } };
  });
  return {
    request, stored: () => stored, setStored: (next: unknown[]) => { stored = next; },
    setCurrent: (next: boolean) => { current = next; }, failWrites: () => { failWrites = true; },
    store: (key = 'host-a') => createRecentSearchStore({ key: () => key, capture: () => ({ current: () => current, request }) }),
  };
}

describe('recent search list contract', () => {
  it('sanitizes Host data: trims, drops malformed entries, dedupes case-insensitively, and caps the list', () => {
    expect(recentSearchesFrom({ data: { recentSearches: [' relay ', '', 3, null, 'Relay', '大搜'] } })).toEqual(['relay', '大搜']);
    expect(recentSearchesFrom({ recentSearches: 'relay' })).toEqual([]);
    expect(recentSearchesFrom({ recentSearches: Array.from({ length: 20 }, (_, i) => `q${i}`) })).toHaveLength(RECENT_SEARCH_LIMIT);
  });

  it('moves a repeated query to the front and keeps the newest casing', () => {
    expect(withRecentSearch(['a', 'relay', 'b'], ' RELAY ')).toEqual(['RELAY', 'a', 'b']);
    expect(withRecentSearch(['a'], '   ')).toEqual(['a']);
    expect(withoutRecentSearch(['a', 'Relay'], 'relay')).toEqual(['a']);
  });
});

describe('recent search store', () => {
  it('reads the Host list and merges a new query over the fresh Host list, not the stale local copy', async () => {
    const host = fakeHost(['old']);
    const store = host.store();
    await store.refresh();
    expect(store.items()).toEqual(['old']);
    host.setStored(['from-other-device', 'old']);
    await store.record('relay');
    expect(host.stored()).toEqual(['relay', 'from-other-device', 'old']);
    expect(store.items()).toEqual(['relay', 'from-other-device', 'old']);
  });

  it('applies writes optimistically and rolls back to the confirmed list when the write fails', async () => {
    const host = fakeHost(['old']);
    const store = host.store();
    await store.refresh();
    host.failWrites();
    const pending = store.record('relay');
    expect(store.items()).toEqual(['relay', 'old']);
    await pending;
    expect(store.items()).toEqual(['old']);
    expect(host.stored()).toEqual(['old']);
  });

  it('serializes remove and clear writes', async () => {
    const host = fakeHost(['a', 'b', 'c']);
    const store = host.store();
    await store.refresh();
    const removed = store.remove('B');
    const cleared = store.clear();
    expect(store.items()).toEqual([]);
    await Promise.all([removed, cleared]);
    expect(host.stored()).toEqual([]);
    expect(host.request.mock.calls.filter(call => call[1] === 'PUT').map(call => call[2])).toEqual([{ recentSearches: ['a', 'c'] }, { recentSearches: [] }]);
  });

  it('does not read through a stale operation and keeps the cached list when a read fails', async () => {
    const host = fakeHost(['a']);
    const store = host.store();
    await store.refresh();
    host.setCurrent(false);
    await store.refresh();
    expect(host.request).toHaveBeenCalledTimes(1);
    host.setCurrent(true);
    host.request.mockRejectedValueOnce(new Error('offline'));
    await store.refresh();
    expect(store.items()).toEqual(['a']);
  });

  it('ignores empty queries without touching the Host', async () => {
    const host = fakeHost();
    await host.store().record('   ');
    expect(host.request).not.toHaveBeenCalled();
  });
});
