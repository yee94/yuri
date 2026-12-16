import { cleanup, computed, effect, host, signal, Storage, untracked, type Accessor, type Signal } from 'nsh';
import { showNativeConfirm } from '../confirm-dialog';
import * as runtimeState from '../state';
import { record, runtimeEventDataFrom, runtimeEventFrom, text, type RuntimeEvent } from '../model';
import { runtimeScopeFrom, sameRuntimeScope, type RemoteRuntimeTarget } from '../runtime-scope';
import { observeRemoteEvents } from '../runtime';
import type { ToastMessage } from '../error-notice';
import { createActive, isLifecycleActive } from './scope';

/** Auto-cleaned single timeout controller. */
export function createTimeout() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const active = signal(false);
  const clear = () => { if (handle !== undefined) { clearTimeout(handle); handle = undefined; } if (untracked(active)) active.set(false); };
  const schedule = (fn: () => void, delayMs: number) => {
    clear(); active.set(true);
    handle = setTimeout(() => { handle = undefined; active.set(false); fn(); }, Math.max(0, delayMs));
  };
  cleanup(clear);
  return { schedule, clear, active: active as Accessor<boolean> };
}

/** Auto-cleaned reactive interval that automatically pauses when inactive or delay is falsy. */
export function createInterval(fn: () => void, delay: number | Accessor<number | false | null | undefined>, options: { active?: () => boolean; immediate?: boolean } = {}) {
  const isActive = createActive(options.active);
  effect(() => {
    const ms = typeof delay === 'function' ? delay() : delay;
    if (!isActive() || typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return;
    if (options.immediate) untracked(fn);
    const id = setInterval(() => { if (isActive()) untracked(fn); }, ms);
    cleanup(() => clearInterval(id));
  });
}

/** Auto-cleaned debounced callback with cancel & flush. */
export function createDebouncedCallback<TArgs extends unknown[]>(fn: (...args: TArgs) => void, waitMs: number) {
  const timer = createTimeout();
  let lastArgs: TArgs | undefined;
  const cancel = () => { timer.clear(); lastArgs = undefined; };
  const flush = () => { if (!lastArgs) return; const args = lastArgs; cancel(); fn(...args); };
  const run = (...args: TArgs) => { lastArgs = args; timer.schedule(() => { const next = lastArgs!; lastArgs = undefined; fn(...next); }, waitMs); };
  return { run, cancel, flush };
}

/** Auto-cleaned leading/trailing throttled callback. */
export function createThrottledCallback<TArgs extends unknown[]>(fn: (...args: TArgs) => void, waitMs: number) {
  const timer = createTimeout();
  let lastRun = 0, pending: TArgs | undefined;
  const cancel = () => { timer.clear(); pending = undefined; };
  const run = (...args: TArgs) => {
    const remaining = waitMs - (Date.now() - lastRun);
    if (remaining <= 0) { cancel(); lastRun = Date.now(); fn(...args); return; }
    pending = args;
    if (!untracked(timer.active)) timer.schedule(() => { const next = pending; pending = undefined; if (next) { lastRun = Date.now(); fn(...next); } }, remaining);
  };
  return { run, cancel };
}

/** Reactive debounced mirror of an accessor with automatic cleanup. */
export function createDebouncedSignal<T>(source: Accessor<T>, waitMs: number): Accessor<T> {
  const value = signal<T>(untracked(source)), debounced = createDebouncedCallback((next: T) => value.set(next), waitMs);
  let initialized = false;
  effect(() => { const next = source(); if (!initialized) { initialized = true; return; } debounced.run(next); });
  return value;
}

export type RuntimeEventOptions = {
  events?: readonly string[];
  match?: (event: RuntimeEvent) => boolean;
  key?: 'global' | 'chat' | 'any';
  debounceMs?: number;
  remote?: RemoteRuntimeTarget;
  active?: () => boolean;
  onConnected?: () => void;
};

/** Scope-fenced NSH runtime event subscriber with optional remote stream support and debounced coalescing. */
export function createRuntimeEvent(options: RuntimeEventOptions, handler: (events: readonly RuntimeEvent[]) => void) {
  const isActive = createActive(options.active, false), expectedKey = options.key ?? 'global', eventSet = options.events ? new Set(options.events) : null;
  const debounceMs = options.debounceMs ?? 0, timer = createTimeout();
  let queue: RuntimeEvent[] = [];

  const flush = () => { timer.clear(); if (!queue.length) return; const items = queue; queue = []; if (isActive()) handler(items); };
  const dispatch = (event: RuntimeEvent) => {
    if (!isActive() || (expectedKey !== 'any' && event.key !== expectedKey) || (eventSet && !eventSet.has(event.type)) || (options.match && !options.match(event))) return;
    if (debounceMs <= 0) { handler([event]); return; }
    queue.push(event);
    if (!untracked(timer.active)) timer.schedule(flush, debounceMs);
  };

  if (options.remote) {
    effect(() => {
      const scope = runtimeState.app.runtimeScope();
      if (!scope || !isActive()) return;
      cleanup(observeRemoteEvents(scope, options.remote!, {
        onEvent: e => dispatch({ key: 'global', body: e.payload, type: text(e.payload.type), directory: e.directory ?? '' }),
        onConnected: () => { if (isActive()) options.onConnected?.(); },
      }));
    });
  } else if (
    Object.prototype.hasOwnProperty.call(runtimeState, 'subscribeRuntimeEvents')
    && typeof runtimeState.subscribeRuntimeEvents === 'function'
  ) {
    const subscribe = runtimeState.subscribeRuntimeEvents;
    const isPooled = Object.prototype.hasOwnProperty.call(runtimeState, 'hasActiveHostRuntime')
      && typeof runtimeState.hasActiveHostRuntime === 'function'
      ? runtimeState.hasActiveHostRuntime
      : null;
    effect(() => {
      runtimeState.app.runtimeScope();
      const pooled = isPooled ? isPooled() : false;
      cleanup(subscribe((event, envelope) => {
        if (!isActive()) return;
        if (!pooled) {
          try { if (!sameRuntimeScope(runtimeScopeFrom(envelope.expectedHost), runtimeState.app.runtimeScope())) return; } catch { return; }
        }
        dispatch(event);
      }));
    });
  } else {
    const accepts = (payload: unknown) => {
      try { return sameRuntimeScope(runtimeScopeFrom(record(payload).expectedHost), runtimeState.app.runtimeScope()); } catch { return false; }
    };
    cleanup(host.on('runtime.events', payload => {
      if (!isActive() || !accepts(payload)) return;
      const env = record(payload), key = env.key;
      if ((key !== 'global' && key !== 'chat') || !Array.isArray(env.items)) return;
      for (const item of env.items) {
        if (typeof item !== 'string') continue;
        const event = runtimeEventDataFrom(key, item);
        if (event) dispatch(event);
      }
    }));
    cleanup(host.on('runtime.event', payload => {
      if (!isActive() || !accepts(payload)) return;
      const event = runtimeEventFrom(payload);
      if (event) dispatch(event);
    }));
  }
  cleanup(() => { queue = []; });
}

export type StorageSignalOptions<T> = {
  parse?: (raw: string) => T;
  serialize?: (value: T) => string;
  debounceMs?: number;
  storage?: Pick<typeof Storage, 'getItem' | 'setItem' | 'removeItem'>;
};

/** Reactive persistent signal backed by NSH `Storage` with safe JSON codec, async hydration, and debounced writes. */
export function createStorageSignal<T>(
  key: string | Accessor<string | null>,
  fallback: T,
  options: StorageSignalOptions<T> = {},
): readonly [Accessor<T>, (next: T | ((prev: T) => T)) => void, Readonly<{ ready: Accessor<boolean>; flush: () => Promise<void>; remove: () => Promise<void> }>] {
  const store = options.storage ?? Storage, parse = options.parse ?? (raw => JSON.parse(raw) as T), serialize = options.serialize ?? (val => JSON.stringify(val));
  const debounceMs = options.debounceMs ?? 120, value: Signal<T> = signal<T>(fallback), ready = signal(false);
  let alive = true, dirty = false, pendingKey: string | null = null, readVersion = 0;
  const resolveKey = () => (typeof key === 'function' ? key() : key);

  const flush = async () => {
    const target = pendingKey ?? untracked(resolveKey);
    if (!dirty || !target) return;
    dirty = false; pendingKey = null;
    await store.setItem(target, serialize(untracked(value))).catch(() => {});
  };
  const debouncedFlush = createDebouncedCallback(() => { void flush(); }, debounceMs);

  effect(() => {
    const currentKey = resolveKey(), version = ++readVersion;
    untracked(() => {
      debouncedFlush.cancel(); dirty = false; pendingKey = null;
      if (!currentKey) { value.set(fallback); ready.set(true); return; }
      ready.set(false);
      void Promise.resolve(store.getItem(currentKey)).then(raw => {
        if (!alive || version !== readVersion) return;
        if (raw !== null && raw !== undefined) { try { value.set(parse(raw)); } catch { value.set(fallback); } } else value.set(fallback);
        ready.set(true);
      }).catch(() => { if (alive && version === readVersion) ready.set(true); });
    });
  });

  cleanup(() => { alive = false; if (dirty) void flush(); });

  const setValue = (next: T | ((prev: T) => T)) => {
    const prev = untracked(value), resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
    if (Object.is(prev, resolved)) return;
    value.set(resolved);
    const currentKey = untracked(resolveKey);
    if (!currentKey) return;
    dirty = true; pendingKey = currentKey;
    if (debounceMs <= 0) void flush(); else debouncedFlush.run();
  };

  const remove = async () => {
    debouncedFlush.cancel(); dirty = false; pendingKey = null; value.set(fallback);
    const currentKey = untracked(resolveKey);
    if (currentKey) await store.removeItem(currentKey).catch(() => {});
  };
  return [value, setValue, { ready, flush, remove }] as const;
}

/** Unified pull-to-refresh helper with refreshing state and drag threshold. */
export function createPullToRefresh(onRefresh: () => Promise<unknown> | void, options: { active?: () => boolean; busy?: () => boolean; threshold?: number } = {}) {
  const refreshing = signal(false), threshold = options.threshold ?? 56, active = options.active ?? isLifecycleActive;
  const trigger = async () => {
    if (!active() || refreshing() || options.busy?.()) return;
    refreshing.set(true);
    try { await onRefresh(); } finally { if (active()) refreshing.set(false); }
  };
  return { refreshing: refreshing as Accessor<boolean>, trigger, onScrollDragEnd: (e: { offset: { y: number } }) => { if (e.offset.y <= -threshold) void trigger(); } };
}

/** Preserves ToastMessage identity when kind/title/description are unchanged so toasts do not re-trigger. */
export function createToastSignal(read: () => ToastMessage | null): Accessor<ToastMessage | null> {
  return computed((prev: ToastMessage | null | undefined): ToastMessage | null => {
    const next = read();
    return next && prev && next.kind === prev.kind && next.title === prev.title && next.description === prev.description ? prev : next;
  });
}

/** Guards `showNativeConfirm` with a confirming lock and optional current-scope check. */
export function createConfirmAction<TArgs extends unknown[] = []>(options: {
  dialog: (...args: TArgs) => Parameters<typeof showNativeConfirm>[0];
  confirmActionId: string;
  onConfirm: (...args: TArgs) => Promise<void> | void;
  current?: () => boolean;
}) {
  const confirming = signal(false);
  const run = async (...args: TArgs): Promise<boolean> => {
    if (confirming() || (options.current && !options.current())) return false;
    confirming.set(true);
    try {
      const answer = await showNativeConfirm(options.dialog(...args));
      if ((options.current && !options.current()) || answer.action !== options.confirmActionId) return false;
      await options.onConfirm(...args);
      return true;
    } finally { confirming.set(false); }
  };
  return { confirming: confirming as Accessor<boolean>, run };
}
