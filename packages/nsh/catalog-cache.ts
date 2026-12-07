/** Runtime-only GET continuity. No credentials, transport objects, timers or live authority. */
export function createNativeCatalogCache(maxEntries = 48, maxBytes = 8 * 1024 * 1024) {
  type Entry = { value?: unknown; bytes: number; revision: number; flight?: Promise<unknown> };
  const entries = new Map<string, Entry>();
  const touch = (key: string, entry: Entry) => (entries.delete(key), entries.set(key, entry), entry);
  const entryFor = (key: string) => touch(key, entries.get(key) ?? { bytes: 0, revision: 0 });
  function trim() {
    let bytes = 0;
    for (const e of entries.values()) bytes += e.bytes;
    for (const [key, e] of entries) { if (entries.size <= maxEntries && bytes <= maxBytes) break; bytes -= e.bytes; entries.delete(key); }
  }
  function store<T>(key: string, entry: Entry, value: T): T {
    // UTF-16 upper bound avoids TextEncoder/browser dependencies in QuickJS.
    const encoded = JSON.stringify(value), bytes = encoded.length * 2;
    if (bytes > maxBytes) { entries.delete(key); return value; }
    if (entry.value !== undefined && JSON.stringify(entry.value) === encoded) { touch(key, entry); trim(); return entry.value as T; }
    entry.value = value; entry.bytes = bytes; touch(key, entry); trim();
    return value;
  }
  return {
    peek<T>(key: string): T | undefined { const e = entries.get(key); return e ? touch(key, e).value as T | undefined : undefined; },
    seed<T>(key: string, value: T): boolean {
      if (entries.get(key)?.value !== undefined) return false;
      const e = entryFor(key); store(key, e, value); return e.value !== undefined;
    },
    write<T>(key: string, value: T) { const e = entryFor(key); e.revision++; store(key, e, value); },
    refresh<T>(key: string, load: (previous: T | undefined) => Promise<T>): Promise<T> {
      const e = entryFor(key);
      if (e.flight) return e.flight as Promise<T>;
      const revision = e.revision;
      const work = Promise.resolve().then(() => load(e.value as T | undefined)).then(value =>
        // A confirmed mutation wins over the GET that started before it.
        entries.get(key) !== e ? value : e.revision !== revision ? e.value as T : store(key, e, value));
      e.flight = work;
      void work.finally(() => { if (e.flight === work) e.flight = undefined; trim(); }).catch(() => {});
      return work;
    },
    clear() { entries.clear(); },
  };
}
export const nativeCatalogCache = createNativeCatalogCache();
