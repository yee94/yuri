import { computed, effect, signal, untracked, type Accessor, type Signal } from 'nsh';
import type { NativeBodyRow } from './transcript-body-model';

/** The List tracks order; each mounted cell tracks only its own row payload. */
export function createNativeHistoryList(rows: Accessor<readonly NativeBodyRow[]>) {
  const keys = computed<string[]>(previous => {
    const next = rows();
    if (previous?.length === next.length && next.every((row, index) => row.key === previous[index])) return previous;
    return next.map(row => row.key);
  });
  const indexes = computed(() => new Map(keys().map((key, index) => [key, index])));
  const listeners = new Map<string, Set<Signal<NativeBodyRow | undefined>>>();
  const read = (key: string) => {
    const index = indexes().get(key);
    return index === undefined ? undefined : rows()[index];
  };
  let previousRows: readonly NativeBodyRow[] = [];
  let previousKeys: string[] | undefined;
  effect(() => {
    const next = rows(), nextKeys = keys();
    if (nextKeys === previousKeys) {
      for (let index = 0; index < next.length; index++) {
        const row = next[index]!;
        if (row === previousRows[index]) continue;
        listeners.get(row.key)?.forEach(value => value.set(row));
      }
    } else {
      for (const [key, subscribers] of listeners) {
        const row = untracked(() => read(key));
        subscribers.forEach(value => { if (untracked(value) !== row) value.set(row); });
      }
    }
    previousRows = next;
    previousKeys = nextKeys;
  });

  function observe(key: Accessor<string>) {
    const value = signal<NativeBodyRow | undefined>(untracked(() => read(key())));
    effect(() => {
      const id = key();
      let subscribers = listeners.get(id);
      if (!subscribers) listeners.set(id, subscribers = new Set());
      subscribers.add(value);
      value.set(untracked(() => read(id)));
      return () => {
        subscribers.delete(value);
        if (!subscribers.size) listeners.delete(id);
      };
    });
    return value;
  }
  return { keys, observe, indexOf: (key: string) => indexes().get(key) };
}
