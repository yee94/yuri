/**
 * Lightweight fine-grained reactive runtime mirroring NSH's signal/computed/effect/batch/cleanup/untracked
 * for fast Vitest unit tests without requiring the native NSH host.
 */

type Computation = {
  run: () => void;
  deps: Set<Set<Computation>>;
  cleanups: Array<() => void>;
  disposed: boolean;
};

export function createTestNshRuntime() {
  let currentComp: Computation | null = null;
  let currentCleanups: Array<() => void> | null = null;
  let batchDepth = 0;
  const queued = new Set<Computation>();
  const rootCleanups: Array<() => void> = [];

  function flush() {
    if (batchDepth > 0) return;
    while (queued.size > 0) {
      const next = [...queued];
      queued.clear();
      for (const comp of next) {
        if (!comp.disposed) comp.run();
      }
    }
  }

  function signal<T>(initial: T, options?: { equals?: false | ((a: T, b: T) => boolean) }) {
    let value = initial;
    const subs = new Set<Computation>();
    const equals = options?.equals;
    const read = (() => {
      if (currentComp) {
        subs.add(currentComp);
        currentComp.deps.add(subs);
      }
      return value;
    }) as {
      (): T;
      set: (next: T) => void;
      update: (fn: (prev: T) => T) => void;
    };
    read.set = (next: T) => {
      const same = equals === false ? false : equals ? equals(value, next) : Object.is(value, next);
      if (same) return;
      value = next;
      for (const sub of [...subs]) queued.add(sub);
      flush();
    };
    read.update = (fn: (prev: T) => T) => {
      read.set(fn(value));
    };
    return read;
  }

  function untracked<T>(fn: () => T): T {
    const prev = currentComp;
    currentComp = null;
    try {
      return fn();
    } finally {
      currentComp = prev;
    }
  }

  function batch<T>(fn: () => T): T {
    batchDepth++;
    try {
      return fn();
    } finally {
      batchDepth--;
      flush();
    }
  }

  function cleanup(fn: () => void) {
    if (currentCleanups) currentCleanups.push(fn);
    else rootCleanups.push(fn);
  }

  function runCleanups(list: Array<() => void>) {
    const copy = list.splice(0, list.length);
    for (const fn of copy) fn();
  }

  function detach(comp: Computation) {
    for (const set of comp.deps) set.delete(comp);
    comp.deps.clear();
  }

  function effect(fn: () => void | (() => void)) {
    const comp: Computation = {
      deps: new Set(),
      cleanups: [],
      disposed: false,
      run() {
        if (comp.disposed) return;
        runCleanups(comp.cleanups);
        detach(comp);
        const prevComp = currentComp;
        const prevCleanups = currentCleanups;
        currentComp = comp;
        currentCleanups = comp.cleanups;
        try {
          const ret = fn();
          if (typeof ret === 'function') comp.cleanups.push(ret);
        } finally {
          currentComp = prevComp;
          currentCleanups = prevCleanups;
        }
      },
    };
    cleanup(() => {
      comp.disposed = true;
      runCleanups(comp.cleanups);
      detach(comp);
      queued.delete(comp);
    });
    comp.run();
  }

  function computed<T>(fn: (prev: T | undefined) => T, options?: { equals?: false | ((a: T, b: T) => boolean) }) {
    const out = signal<T>(undefined as T, options);
    let prev: T | undefined;
    effect(() => {
      prev = fn(prev);
      out.set(prev);
    });
    return () => out();
  }

  const lifecycleSig = signal<'active' | 'background' | 'inactive'>('active');
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const host = {
    on(event: string, listener: (payload: unknown) => void) {
      let set = eventListeners.get(event);
      if (!set) {
        set = new Set();
        eventListeners.set(event, set);
      }
      set.add(listener);
      return () => set!.delete(listener);
    },
    emit(event: string, payload: unknown) {
      eventListeners.get(event)?.forEach(fn => fn(payload));
    },
  };

  const storageMap = new Map<string, string>();
  const Storage = {
    getItem: async (key: string) => storageMap.get(key) ?? null,
    setItem: async (key: string, value: string) => { storageMap.set(key, value); },
    removeItem: async (key: string) => { storageMap.delete(key); },
    _map: storageMap,
  };

  function disposeAll() {
    runCleanups(rootCleanups);
    queued.clear();
  }

  return {
    signal,
    computed,
    effect,
    batch,
    untracked,
    cleanup,
    lifecycle: lifecycleSig,
    host,
    Storage,
    disposeAll,
  };
}
