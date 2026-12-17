import { computed, effect, signal, untracked, type Accessor, type Signal } from 'nsh';
import type { NativeBodyRow } from './transcript-body-model';

/** The List tracks order; each mounted cell tracks only its own row payload. */
export function createNativeHistoryList(rows: Accessor<readonly NativeBodyRow[]>) {
  const keys = computed((prev: string[] | undefined): string[] => { const next = rows(); return prev?.length === next.length && next.every((r, i) => r.key === prev[i]) ? prev : next.map(r => r.key); });
  const indexes = computed(() => new Map(keys().map((k, i) => [k, i]))), listeners = new Map<string, Set<Signal<NativeBodyRow | undefined>>>();
  const read = (key: string) => { const i = indexes().get(key); return i === undefined ? undefined : rows()[i]; };
  let previousRows: readonly NativeBodyRow[] = [], previousKeys: string[] | undefined;
  effect(() => {
    const next = rows(), nextKeys = keys();
    if (nextKeys === previousKeys) next.forEach((row, i) => { if (row !== previousRows[i]) listeners.get(row.key)?.forEach(v => v.set(row)); });
    else for (const [key, subs] of listeners) { const row = untracked(() => read(key)); subs.forEach(v => { if (untracked(v) !== row) v.set(row); }); }
    previousRows = next; previousKeys = nextKeys;
  });
  return {
    keys, indexOf: (key: string) => indexes().get(key),
    observe(key: Accessor<string>) {
      const value = signal<NativeBodyRow | undefined>(untracked(() => read(key())));
      effect(() => {
        const id = key(), subs = listeners.get(id) ?? listeners.set(id, new Set()).get(id)!;
        subs.add(value); value.set(untracked(() => read(id)));
        return () => { subs.delete(value); if (!subs.size) listeners.delete(id); };
      });
      return value;
    },
  };
}
