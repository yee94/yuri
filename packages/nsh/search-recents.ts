import { signal } from 'nsh';
import { record, unwrap } from './model';
import { app, captureHostOperation } from './state';

export const RECENT_SEARCH_LIMIT = 10;
const MAX_QUERY_LENGTH = 200;
const SETTINGS_PATH = '/api/config/settings';

const normalizeQuery = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, MAX_QUERY_LENGTH) : '';
const sameQuery = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();

/** Host settings own `recentSearches`, newest first; malformed entries are dropped instead of failing the list. */
export function recentSearchesFrom(settings: unknown): string[] {
  const raw = record(unwrap(settings)).recentSearches, result: string[] = [];
  if (!Array.isArray(raw)) return result;
  for (const entry of raw) {
    const query = normalizeQuery(entry);
    if (query && !result.some(item => sameQuery(item, query))) result.push(query);
    if (result.length >= RECENT_SEARCH_LIMIT) break;
  }
  return result;
}

export function withRecentSearch(list: readonly string[], query: string): string[] {
  const next = normalizeQuery(query);
  return next ? [next, ...list.filter(item => !sameQuery(item, next))].slice(0, RECENT_SEARCH_LIMIT) : [...list];
}

export const withoutRecentSearch = (list: readonly string[], query: string): string[] => list.filter(item => !sameQuery(item, query));

type RecentSearchOperation = { current(): boolean; request(path: string, method?: string, body?: unknown): Promise<unknown> };
type RecentSearchDeps = { key: () => string; capture: () => RecentSearchOperation };

/**
 * Recent global searches synced through Host settings so every client sees one list.
 * Writes re-read the Host list first so concurrent devices merge instead of overwriting,
 * apply optimistically, and fall back to the last confirmed list when the write fails.
 */
export function createRecentSearchStore(deps: RecentSearchDeps) {
  const state = signal<{ key: string; items: string[] }>({ key: '', items: [] });
  const confirmed = new Map<string, string[]>();
  let readSeq = 0, pendingWrites = 0, queue: Promise<void> = Promise.resolve();
  const publish = (key: string, items: string[]) => state.set({ key, items });
  const items = () => { const current = state(), key = deps.key(); return key && current.key === key ? current.items : confirmed.get(key) ?? []; };

  async function refresh() {
    const key = deps.key();
    if (!key) return;
    const op = deps.capture(), seq = ++readSeq;
    if (!op.current()) return;
    try {
      const next = recentSearchesFrom(await op.request(SETTINGS_PATH));
      if (seq !== readSeq || pendingWrites > 0 || deps.key() !== key) return;
      confirmed.set(key, next); publish(key, next);
    } catch { /* Keep the cached list; a failed read is not an empty history. */ }
  }

  function mutate(change: (list: readonly string[]) => string[]) {
    const key = deps.key();
    if (!key) return Promise.resolve();
    readSeq++; pendingWrites++;
    publish(key, change(items()));
    const run = async () => {
      try {
        const op = deps.capture();
        const fresh = recentSearchesFrom(await op.request(SETTINGS_PATH));
        const saved = await op.request(SETTINGS_PATH, 'PUT', { recentSearches: change(fresh) });
        if (deps.key() !== key) return;
        const next = recentSearchesFrom(saved);
        confirmed.set(key, next);
        if (pendingWrites === 1) publish(key, next);
      } catch {
        if (deps.key() === key && pendingWrites === 1) publish(key, confirmed.get(key) ?? []);
      } finally { pendingWrites--; }
    };
    return (queue = queue.then(run, run));
  }

  return {
    items, refresh,
    record: (query: string) => normalizeQuery(query) ? mutate(list => withRecentSearch(list, query)) : Promise.resolve(),
    remove: (query: string) => mutate(list => withoutRecentSearch(list, query)),
    clear: () => mutate(() => []),
  };
}

/** One store per process: the mobile search page and the desktop palette read the same Host list. */
export const recentSearches = createRecentSearchStore({
  key: () => { const c = app.connection(); return c ? JSON.stringify([c.id, c.url, c.authorizationID ?? null]) : ''; },
  capture: () => captureHostOperation(),
});
