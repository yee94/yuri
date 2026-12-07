import { batch, signal, untracked, type Accessor, type Signal } from 'nsh';

export type StoreState<T extends Record<string, unknown>> = { readonly [K in keyof T]: Accessor<T[K]> };
export type StoreUpdater<T extends Record<string, unknown>> = {
  <K extends keyof T>(key: K, value: T[K] | ((prev: T[K]) => T[K])): void;
  (partial: Partial<T> | ((prev: T) => Partial<T>)): void;
  reset: (next?: Partial<T>) => void;
  peek: () => T;
};

/** Fine-grained Solid-style signal store: one Signal per field, batched & Object.is deduped. */
export function createStore<T extends Record<string, unknown>>(initial: T): readonly [StoreState<T>, StoreUpdater<T>] {
  const keys = Object.keys(initial) as Array<keyof T>, defaults = { ...initial };
  const signals = {} as { [K in keyof T]: Signal<T[K]> }, state = {} as { [K in keyof T]: Accessor<T[K]> };
  for (const key of keys) signals[key] = state[key] = signal<T[typeof key]>(initial[key]);

  const peek = (): T => untracked(() => {
    const snapshot = {} as T;
    for (const key of keys) snapshot[key] = signals[key]();
    return snapshot;
  });

  function setSingle<K extends keyof T>(key: K, next: T[K] | ((prev: T[K]) => T[K])) {
    const entry = signals[key];
    if (!entry) return;
    const prev = untracked(entry), value = typeof next === 'function' ? (next as (p: T[K]) => T[K])(prev) : next;
    if (!Object.is(prev, value)) entry.set(value);
  }

  function setState<K extends keyof T>(key: K, value: T[K] | ((prev: T[K]) => T[K])): void;
  function setState(partial: Partial<T> | ((prev: T) => Partial<T>)): void;
  function setState(keyOrPartial: keyof T | Partial<T> | ((prev: T) => Partial<T>), value?: unknown): void {
    if (typeof keyOrPartial !== 'object' && typeof keyOrPartial !== 'function') { setSingle(keyOrPartial, value as T[keyof T]); return; }
    const patch = typeof keyOrPartial === 'function' ? keyOrPartial(peek()) : keyOrPartial;
    if (!patch || typeof patch !== 'object') return;
    batch(() => { for (const key of Object.keys(patch) as Array<keyof T>) if (Object.prototype.hasOwnProperty.call(signals, key)) setSingle(key, patch[key] as T[typeof key]); });
  }

  setState.reset = (next?: Partial<T>) => { const merged = next ? { ...defaults, ...next } : defaults; batch(() => { for (const key of keys) setSingle(key, merged[key]); }); };
  setState.peek = peek;
  return [state as StoreState<T>, setState as StoreUpdater<T>] as const;
}

/** Reactive keyed Set with per-key fine-grained signals. */
export function createKeySet<K extends string = string>(initial: Iterable<K> = []) {
  const members = new Set<K>(initial), listSignal = signal<readonly K[]>([...members]), perKey = new Map<K, Signal<boolean>>();
  const slot = (key: K) => { let s = perKey.get(key); if (!s) { s = signal(members.has(key)); perKey.set(key, s); } return s; };
  const mutate = (key: K, present: boolean) => {
    if (members.has(key) === present) return;
    if (present) members.add(key); else members.delete(key);
    batch(() => { perKey.get(key)?.set(present); listSignal.set([...members]); });
  };
  return {
    has: (key: K): boolean => slot(key)(),
    peekHas: (key: K): boolean => members.has(key),
    values: listSignal as Accessor<readonly K[]>,
    size: () => listSignal().length,
    add: (key: K) => mutate(key, true),
    delete: (key: K) => mutate(key, false),
    toggle: (key: K) => { const next = !members.has(key); mutate(key, next); return next; },
    clear() {
      if (!members.size) return;
      const prev = [...members]; members.clear();
      batch(() => { for (const key of prev) perKey.get(key)?.set(false); listSignal.set([]); });
    },
  };
}
