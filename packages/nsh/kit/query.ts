import { batch, cleanup, effect, untracked, type Accessor } from 'nsh';
import type { RemoteRuntimeTarget, RuntimeScope } from '../runtime-scope';
import type { RuntimeEvent } from '../model';
import { createScopeLane, type ScopeLane, type ScopeLaneController, type ScopeLaneRequest, type ScopeLaneTransaction } from './scope';
import { createInterval, createRuntimeEvent } from './primitives';
import { createKeySet, createStore } from './store';

export type QueryKey = readonly unknown[];
export type QueryStatus = 'idle' | 'loading' | 'success' | 'error';
export const serializeQueryKey = (key: QueryKey): string => JSON.stringify(key);
export function queryKeyMatches(target: QueryKey, prefix: QueryKey): boolean {
  if (prefix.length > target.length) return false;
  return prefix.every((b, i) => {
    const a = target[i];
    return a === b || (!!a && !!b && typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));
  });
}

type CacheEvent = 'data' | 'invalidate' | 'remove';
type CacheEntry = { key: QueryKey; serialized: string; data: unknown; hasData: boolean; updatedAt: number; bytes: number; revision: number; invalidation: number; fetchSeq: number; flight?: { revision: number; seq: number; signal?: AbortSignal; promise: Promise<unknown> }; listeners: Set<(event: CacheEvent) => void> };
export type QueryClientOptions = { maxEntries?: number; maxBytes?: number; now?: () => number };

/** Signal-native TanStack-Query-style cache & invalidation engine. */
export function createQueryClient(options: QueryClientOptions = {}) {
  const maxEntries = options.maxEntries ?? 128, maxBytes = options.maxBytes ?? 8 * 1024 * 1024, now = options.now ?? Date.now;
  const entries = new Map<string, CacheEntry>();
  const touch = (e: CacheEntry) => { entries.delete(e.serialized); entries.set(e.serialized, e); };
  const notify = (e: CacheEntry, event: CacheEvent) => { for (const fn of [...e.listeners]) fn(event); };
  const estimateBytes = (v: unknown) => { try { const s = JSON.stringify(v); return s ? s.length * 2 : 0; } catch { return 0; } };
  const matcherOf = (m?: QueryKey | ((key: QueryKey) => boolean)) => (!m ? () => true : typeof m === 'function' ? m : (k: QueryKey) => queryKeyMatches(k, m));

  const entryFor = (key: QueryKey): CacheEntry => {
    const serialized = serializeQueryKey(key);
    let entry = entries.get(serialized);
    if (!entry) { entry = { key, serialized, data: undefined, hasData: false, updatedAt: 0, bytes: 0, revision: 0, invalidation: 0, fetchSeq: 0, listeners: new Set() }; entries.set(serialized, entry); }
    else touch(entry);
    return entry;
  };

  const trim = () => {
    let totalBytes = 0;
    for (const e of entries.values()) totalBytes += e.bytes;
    for (const [k, e] of entries) {
      if (entries.size <= maxEntries && totalBytes <= maxBytes) break;
      if (e.listeners.size > 0 || e.flight) continue;
      totalBytes -= e.bytes; entries.delete(k);
    }
  };

  const getQueryData = <T>(key: QueryKey): T | undefined => { const e = entries.get(serializeQueryKey(key)); if (!e?.hasData) return undefined; touch(e); return e.data as T; };
  const hasQueryData = (key: QueryKey) => entries.get(serializeQueryKey(key))?.hasData === true;
  const isFresh = (key: QueryKey, staleTime: number) => { const e = entries.get(serializeQueryKey(key)); if (!e?.hasData || e.updatedAt === 0) return false; const age = now() - e.updatedAt; return age >= 0 && age < staleTime; };

  function setQueryData<T>(key: QueryKey, updater: T | ((prev: T | undefined) => T), markFresh = true): T {
    const e = entryFor(key), prev = e.hasData ? (e.data as T) : undefined;
    const next = typeof updater === 'function' ? (updater as (p: T | undefined) => T)(prev) : updater;
    const bytes = estimateBytes(next);
    e.revision++; e.data = next; e.hasData = true; e.bytes = bytes <= maxBytes ? bytes : 0;
    if (markFresh) e.updatedAt = now();
    if (bytes <= maxBytes) { touch(e); trim(); }
    notify(e, 'data');
    return next;
  }

  function invalidateQueries(matcher?: QueryKey | ((key: QueryKey) => boolean)) {
    const match = matcherOf(matcher);
    for (const e of [...entries.values()]) if (match(e.key)) { e.updatedAt = 0; e.invalidation++; notify(e, 'invalidate'); }
  }

  function removeQueries(matcher?: QueryKey | ((key: QueryKey) => boolean)) {
    const match = matcherOf(matcher);
    for (const [k, e] of [...entries]) if (match(e.key)) {
      e.hasData = false; e.data = undefined; e.updatedAt = 0; e.flight = undefined; e.invalidation++;
      notify(e, 'remove');
      if (e.listeners.size === 0) entries.delete(k);
    }
  }

  function fetch<T>(key: QueryKey, loader: (previous: T | undefined) => Promise<T>, opts: { force?: boolean; staleTime?: number; signal?: AbortSignal; accept?: (next: T, prev: T | undefined) => boolean } = {}): Promise<T> {
    const e = entryFor(key), staleTime = opts.staleTime ?? 10_000;
    if (!opts.force && isFresh(key, staleTime)) return Promise.resolve(e.data as T);
    if (!opts.force && e.flight && e.flight.revision === e.invalidation && !e.flight.signal?.aborted) return e.flight.promise as Promise<T>;
    const startInv = e.invalidation, startRev = e.revision, startSeq = ++e.fetchSeq, prev = e.hasData ? (e.data as T) : undefined;
    const promise = Promise.resolve().then(() => loader(prev)).then(res => {
      if (entries.get(e.serialized) !== e) return res;
      if (opts.signal?.aborted) return res;
      if (e.fetchSeq !== startSeq) return (e.hasData ? e.data : res) as T;
      if (e.revision !== startRev) return e.data as T;
      if (opts.accept && !opts.accept(res, e.hasData ? (e.data as T) : undefined)) return (e.hasData ? e.data : res) as T;
      e.data = res; e.hasData = true; e.bytes = estimateBytes(res); e.updatedAt = e.invalidation === startInv ? now() : 0;
      touch(e); trim(); notify(e, 'data');
      return res;
    });
    const flight = { revision: startInv, seq: startSeq, signal: opts.signal, promise };
    e.flight = flight;
    void promise.finally(() => { if (e.flight === flight) e.flight = undefined; trim(); }).catch(() => {});
    return promise;
  }

  return {
    getQueryData, hasQueryData, isFresh, setQueryData,
    seedQueryData: <T>(key: QueryKey, value: T) => { const e = entryFor(key); if (e.hasData) return false; setQueryData(key, value, false); return true; },
    invalidateQueries, removeQueries, fetch,
    subscribe: (key: QueryKey, fn: (event: CacheEvent) => void) => { const e = entryFor(key); e.listeners.add(fn); return () => { e.listeners.delete(fn); trim(); }; },
    clear: () => removeQueries(),
    size: () => entries.size,
  };
}

export type QueryClient = ReturnType<typeof createQueryClient>;
export const queryClient = createQueryClient();
export type QueryContext<T> = Readonly<{ request: ScopeLaneRequest; signal: AbortSignal; scope: RuntimeScope | null; current: () => boolean; previous: T | undefined }>;
export type CreateQueryOptions<T> = {
  key: () => QueryKey | null | undefined | false;
  queryFn: (ctx: QueryContext<T>) => Promise<T>;
  lane?: ScopeLaneController;
  active?: () => boolean;
  remote?: RemoteRuntimeTarget;
  staleTime?: number;
  initialData?: T;
  keepPreviousData?: boolean;
  accept?: (next: T, prev: T | undefined) => boolean;
  invalidateOn?: { events?: readonly string[]; debounceMs?: number; key?: 'global' | 'chat' | 'any'; match?: (event: RuntimeEvent) => boolean };
  refetchInterval?: number | Accessor<number | false | null | undefined>;
  client?: QueryClient;
};
export type QueryResult<T> = Readonly<{
  data: Accessor<T | undefined>;
  error: Accessor<string>;
  status: Accessor<QueryStatus>;
  isLoading: Accessor<boolean>;
  isFetching: Accessor<boolean>;
  isReady: Accessor<boolean>;
  refetch: (force?: boolean) => Promise<T | undefined>;
  setData: (updater: T | ((prev: T | undefined) => T)) => T | undefined;
  invalidate: () => void;
  lane: ScopeLaneController;
}>;

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Signal-native TanStack Query hook for NSH. */
export function createQuery<T>(options: CreateQueryOptions<T>): QueryResult<T> {
  const client = options.client ?? queryClient, lane = options.lane ?? createScopeLane({ active: options.active, remote: options.remote });
  const staleTime = options.staleTime ?? 10_000, keepPrevious = options.keepPreviousData !== false, hasInit = options.initialData !== undefined;
  const [st, setSt] = createStore<{ data: T | undefined; error: string; isFetching: boolean; isReady: boolean; status: QueryStatus }>({
    data: options.initialData, error: '', isFetching: false, isReady: hasInit, status: hasInit ? 'success' : 'idle',
  });
  let sequence = 0, activeKey: QueryKey | null = null, unsubCache: (() => void) | null = null;
  const fullKey = (): QueryKey | null => { const raw = options.key(); return raw ? [lane.identityKey, ...raw] : null; };
  const resetToInit = () => setSt({ data: options.initialData, isReady: hasInit, status: hasInit ? 'success' : 'idle' });
  const syncFromCache = (key: QueryKey) => {
    if (!client.hasQueryData(key)) return;
    const prevStatus = untracked(st.status);
    setSt({ data: client.getQueryData<T>(key), isReady: true, ...(prevStatus === 'idle' || prevStatus === 'loading' ? { status: 'success' as const } : {}) });
  };

  async function refetch(force = true): Promise<T | undefined> {
    const key = untracked(fullKey), curLane = untracked(lane.lane);
    if (!key || !curLane?.current()) return undefined;
    if (!force && client.isFresh(key, staleTime)) { syncFromCache(key); return untracked(st.data); }
    const attempt = ++sequence, valid = () => attempt === sequence && curLane.current() && !curLane.signal.aborted;
    setSt({ isFetching: true, error: '', ...(untracked(st.isReady) ? {} : { status: 'loading' as const }) });
    try {
      const result = await client.fetch<T>(key, previous => options.queryFn({ request: curLane.request, signal: curLane.signal, scope: curLane.scope, current: valid, previous }), { force, staleTime, signal: curLane.signal, accept: options.accept });
      if (!valid()) return undefined;
      setSt({ data: result, isReady: true, error: '', status: 'success' });
      return result;
    } catch (cause) {
      if (valid()) setSt({ error: errorText(cause), status: 'error' });
      return undefined;
    } finally { if (attempt === sequence) setSt('isFetching', false); }
  }

  const unsubRetire = lane.onRetire(() => { sequence++; setSt('isFetching', false); });

  effect(() => {
    const key = fullKey(), curLane = lane.lane();
    untracked(() => {
      const nextSer = key ? serializeQueryKey(key) : null, prevSer = activeKey ? serializeQueryKey(activeKey) : null;
      if (nextSer !== prevSer) {
        unsubCache?.(); unsubCache = null; activeKey = key;
        if (!key) { sequence++; setSt('isFetching', false); if (!keepPrevious) resetToInit(); return; }
        if (client.hasQueryData(key)) syncFromCache(key); else if (!keepPrevious) resetToInit();
        unsubCache = client.subscribe(key, ev => {
          if (!activeKey || serializeQueryKey(activeKey) !== nextSer) return;
          if (ev === 'data') syncFromCache(key);
          else if (ev === 'invalidate' && untracked(lane.lane)?.current()) void refetch(true);
          else if (ev === 'remove' && !keepPrevious) resetToInit();
        });
      }
      if (key && curLane?.current()) void refetch(false); else { sequence++; setSt('isFetching', false); }
    });
  });

  if (options.invalidateOn) {
    createRuntimeEvent(
      { ...options.invalidateOn, debounceMs: options.invalidateOn.debounceMs ?? 120, key: options.invalidateOn.key ?? 'global', remote: options.remote, active: lane.active, onConnected: () => { void refetch(true); } },
      () => { const key = untracked(fullKey); if (key) client.invalidateQueries(key); else void refetch(true); },
    );
  }
  if (options.refetchInterval !== undefined) createInterval(() => { void refetch(true); }, options.refetchInterval, { active: () => lane.current() && !!untracked(fullKey) });
  cleanup(() => { sequence++; unsubRetire(); unsubCache?.(); unsubCache = null; });

  return {
    data: st.data, error: st.error, status: st.status, isLoading: () => st.isFetching() && !st.isReady(), isFetching: st.isFetching, isReady: st.isReady, refetch,
    setData(updater) {
      const key = untracked(fullKey);
      const next = key ? client.setQueryData(key, updater) : (typeof updater === 'function' ? (updater as (p: T | undefined) => T)(untracked(st.data)) : updater);
      setSt({ data: next, isReady: true });
      return next;
    },
    invalidate: () => { const key = untracked(fullKey); if (key) client.invalidateQueries(key); },
    lane,
  };
}

export type InfinitePageResult<TItem, TCursor = string> = Readonly<{ items: readonly TItem[]; nextCursor: TCursor | null; complete?: boolean }>;
export type CreateInfiniteQueryOptions<TItem, TCursor = string> = {
  key: () => QueryKey | null | undefined | false;
  queryFn: (ctx: QueryContext<readonly TItem[]> & { cursor: TCursor | null }) => Promise<InfinitePageResult<TItem, TCursor>>;
  dedupeBy?: (item: TItem) => string;
  direction?: 'append' | 'prepend';
  lane?: ScopeLaneController;
  active?: () => boolean;
  remote?: RemoteRuntimeTarget;
  staleTime?: number;
};

/** Signal-native cursor pagination query (append or prepend) with automatic dedupe and lease fencing. */
export function createInfiniteQuery<TItem, TCursor = string>(options: CreateInfiniteQueryOptions<TItem, TCursor>) {
  const lane = options.lane ?? createScopeLane({ active: options.active, remote: options.remote });
  const staleTime = options.staleTime ?? 10_000, direction = options.direction ?? 'append';
  const [st, setSt] = createStore<{ items: readonly TItem[]; cursor: TCursor | null; complete: boolean; isReady: boolean; isFetching: boolean; isFetchingNextPage: boolean; error: string }>({
    items: [], cursor: null, complete: false, isReady: false, isFetching: false, isFetchingNextPage: false, error: '',
  });
  let sequence = 0, lastFreshAt = 0, lastKey: string | null = null;

  const mergeItems = (existing: readonly TItem[], incoming: readonly TItem[]) => {
    const fresh = options.dedupeBy ? (() => { const seen = new Set(existing.map(options.dedupeBy!)); return incoming.filter(i => !seen.has(options.dedupeBy!(i))); })() : incoming;
    return direction === 'prepend' ? [...fresh, ...existing] : [...existing, ...fresh];
  };

  async function loadPage(more: boolean, force = true): Promise<boolean> {
    const rawKey = untracked(options.key), curLane = untracked(lane.lane);
    if (!rawKey || !curLane?.current()) return false;
    const ser = serializeQueryKey([lane.identityKey, ...rawKey]);
    if (!more && !force && lastKey === ser && Date.now() - lastFreshAt < staleTime) return true;
    const before = more ? untracked(st.cursor) : null;
    if (more && (untracked(st.isFetching) || before === null || untracked(st.complete))) return false;
    const attempt = ++sequence, valid = () => attempt === sequence && curLane.current() && !curLane.signal.aborted;
    setSt({ isFetching: true, isFetchingNextPage: more, error: '' });
    try {
      const page = await options.queryFn({ request: curLane.request, signal: curLane.signal, scope: curLane.scope, current: valid, previous: untracked(st.items), cursor: before });
      if (!valid()) return false;
      const nextCursor = before !== null && page.nextCursor === before ? null : page.nextCursor;
      setSt({ items: more ? mergeItems(untracked(st.items), page.items) : [...page.items], cursor: nextCursor, complete: page.complete ?? nextCursor === null, isReady: true, error: '' });
      if (!more) { lastKey = ser; lastFreshAt = Date.now(); }
      return true;
    } catch (cause) { if (valid()) setSt('error', errorText(cause)); return false; }
    finally { if (attempt === sequence) setSt({ isFetching: false, isFetchingNextPage: false }); }
  }

  const unsubRetire = lane.onRetire(() => { sequence++; setSt({ isFetching: false, isFetchingNextPage: false }); });
  effect(() => {
    const rawKey = options.key(), curLane = lane.lane();
    untracked(() => {
      const ser = rawKey ? serializeQueryKey([lane.identityKey, ...rawKey]) : null;
      if (ser !== lastKey) {
        sequence++; lastFreshAt = 0;
        if (!ser) { lastKey = null; return; }
        setSt({ cursor: null, complete: false, error: '' });
      }
      if (rawKey && curLane?.current()) void loadPage(false, false);
    });
  });
  cleanup(() => { sequence++; unsubRetire(); });

  return {
    items: st.items, cursor: st.cursor, complete: st.complete, hasNextPage: () => !st.complete() && st.cursor() !== null,
    isReady: st.isReady, isLoading: () => st.isFetching() && !st.isReady(), isFetching: st.isFetching, isFetchingNextPage: st.isFetchingNextPage, error: st.error,
    refetch: (force = true) => loadPage(false, force), fetchNextPage: () => loadPage(true, true),
    setItems: (next: readonly TItem[] | ((prev: readonly TItem[]) => readonly TItem[])) => setSt('items', next),
    invalidate: () => { lastFreshAt = 0; }, lane,
  };
}

export type MutationContext = Readonly<{ request: ScopeLaneRequest; transaction: ScopeLaneTransaction; signal: AbortSignal; scope: RuntimeScope | null; current: () => boolean }>;
export type CreateMutationOptions<TInput, TResult, TContext = unknown> = {
  mutationFn: (input: TInput, ctx: MutationContext) => Promise<TResult>;
  lane?: ScopeLaneController;
  active?: () => boolean;
  remote?: RemoteRuntimeTarget;
  lockKey?: string | ((input: TInput) => string);
  globalLock?: boolean;
  onMutate?: (input: TInput) => TContext | Promise<TContext>;
  onSuccess?: (result: TResult, input: TInput, context: TContext | undefined) => void | Promise<void>;
  onError?: (error: unknown, input: TInput, context: TContext | undefined) => void;
  invalidateKeys?: readonly QueryKey[] | ((result: TResult, input: TInput) => readonly QueryKey[]);
  successNotice?: string | ((result: TResult, input: TInput) => string);
  uncertainOnError?: (error: unknown, input: TInput) => boolean;
  client?: QueryClient;
};

let globalMutationLocks: ReturnType<typeof createKeySet<string>> | null = null;
const getGlobalMutationLocks = () => (globalMutationLocks ??= createKeySet<string>());

/** Signal-native TanStack Mutation with lease fencing, per-key locking, optimistic rollback, and invalidation. */
export function createMutation<TInput = void, TResult = unknown, TContext = unknown>(options: CreateMutationOptions<TInput, TResult, TContext>) {
  const client = options.client ?? queryClient, lane = options.lane ?? createScopeLane({ active: options.active, remote: options.remote });
  const localLocks = createKeySet<string>(), locks = options.globalLock ? getGlobalMutationLocks() : localLocks, uncertainKeys = createKeySet<string>();
  const [st, setSt] = createStore<{ isPending: boolean; error: string; notice: string; data: TResult | undefined }>({ isPending: false, error: '', notice: '', data: undefined });
  const keyOf = (input: TInput) => (!options.lockKey ? '__default__' : typeof options.lockKey === 'function' ? options.lockKey(input) : options.lockKey);
  const scopeLock = (key: string) => (options.globalLock ? `${lane.identityKey}:${key}` : key);

  async function mutateAsync(input: TInput): Promise<TResult | undefined> {
    const curLane: ScopeLane | null = untracked(lane.lane);
    if (!curLane?.current()) return undefined;
    const key = keyOf(input), scoped = scopeLock(key);
    if (locks.peekHas(scoped)) return undefined;
    locks.add(scoped);
    setSt({ isPending: true, error: '', notice: '' });
    let rollback: TContext | undefined;
    try {
      if (options.onMutate) rollback = await options.onMutate(input);
      const result = await options.mutationFn(input, { request: curLane.request, transaction: curLane.transaction, signal: curLane.signal, scope: curLane.scope, current: curLane.current });
      if (!curLane.current()) return undefined;
      uncertainKeys.delete(key); setSt('data', result);
      if (options.invalidateKeys) {
        const prefixes = typeof options.invalidateKeys === 'function' ? options.invalidateKeys(result, input) : options.invalidateKeys;
        for (const prefix of prefixes) client.invalidateQueries([lane.identityKey, ...prefix]);
      }
      if (options.onSuccess) await options.onSuccess(result, input, rollback);
      if (options.successNotice && curLane.current()) {
        const msg = typeof options.successNotice === 'function' ? options.successNotice(result, input) : options.successNotice;
        if (msg) setSt('notice', msg);
      }
      return result;
    } catch (cause) {
      if (curLane.current()) {
        if (options.uncertainOnError?.(cause, input)) uncertainKeys.add(key);
        setSt('error', errorText(cause));
        options.onError?.(cause, input, rollback);
      }
      return undefined;
    } finally {
      locks.delete(scoped);
      if (untracked(localLocks.values).length === 0) setSt('isPending', false);
    }
  }

  return {
    mutate: (input: TInput) => { void mutateAsync(input); }, mutateAsync, isPending: st.isPending,
    isKeyPending: (key: string) => locks.has(scopeLock(key)), uncertainKeys: uncertainKeys.values,
    isUncertain: (key = '__default__') => uncertainKeys.has(key),
    clearUncertain: (key?: string) => (key === undefined ? uncertainKeys.clear() : uncertainKeys.delete(key)),
    error: st.error, notice: st.notice, data: st.data,
    clearFeedback: () => setSt({ error: '', notice: '' }),
    reset: () => { batch(() => { setSt({ error: '', notice: '', data: undefined }); uncertainKeys.clear(); }); },
    lane,
  };
}
