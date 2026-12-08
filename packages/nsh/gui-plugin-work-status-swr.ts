export type WorkStatusSwrHit = Readonly<{
  state: 'fresh' | 'stale';
  status: number;
  contentType: string;
  body: string;
}>;

export type WorkStatusSwrEntry = Readonly<{
  status: number;
  contentType: string;
  body: string;
}>;

type WorkStatusSwrOptions = {
  window: Window;
  origin: string;
  isCurrent(): boolean;
  readCache(key: string): Promise<WorkStatusSwrHit | null>;
  writeCache(key: string, entry: WorkStatusSwrEntry): Promise<void>;
  /** Timers with delay >= this threshold are treated as background polling loops and paused while hidden. */
  pollThresholdMs?: number;
  maxBodyChars?: number;
};

const DEFAULT_POLL_THRESHOLD_MS = 15_000;
const DEFAULT_MAX_BODY_CHARS = 256 * 1024;
const CACHEABLE_MIME_RE = /^(?:application\/json|application\/[a-z0-9.+-]+\+json|text\/)/i;

/** Deterministic 64-bit hex digest so auth headers never leave the WebView in plaintext. */
function hashHeaderSignature(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function normalizeHeaderEntries(headersInit: HeadersInit | undefined): [string, string][] {
  if (!headersInit) return [];
  const pairs: [string, string][] = [];
  if (typeof Headers !== 'undefined' && headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      pairs.push([key.toLowerCase(), value]);
    });
  } else if (Array.isArray(headersInit)) {
    for (const entry of headersInit) {
      if (Array.isArray(entry) && entry.length >= 2) {
        pairs.push([String(entry[0]).toLowerCase(), String(entry[1])]);
      }
    }
  } else if (typeof headersInit === 'object') {
    for (const [key, value] of Object.entries(headersInit)) {
      if (value !== undefined) pairs.push([key.toLowerCase(), String(value)]);
    }
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs;
}

function extractCacheableRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  baseOrigin: string,
): { key: string; url: string } | null {
  const isReq = typeof Request !== 'undefined' && input instanceof Request;
  const method = (init?.method ?? (isReq ? input.method : 'GET')).toUpperCase();
  if (method !== 'GET') return null;
  if (init?.body != null) return null;

  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : isReq ? input.url : '';
  if (!rawUrl) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl, baseOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin === baseOrigin) return null;

  const headerPairs = normalizeHeaderEntries(init?.headers ?? (isReq ? input.headers : undefined));
  const sig = headerPairs.length
    ? hashHeaderSignature(headerPairs.map(([k, v]) => `${k}:${v}`).join('\n'))
    : '0';
  const key = `GET:${parsed.href}#${sig}`;
  if (key.length > 1024) return null;
  return { key, url: parsed.href };
}

function makeCachedResponse(entry: WorkStatusSwrEntry): Response {
  return new Response(entry.body, {
    status: entry.status,
    headers: { 'content-type': entry.contentType || 'application/json; charset=utf-8' },
  });
}

type TrackedTimer = {
  id: number;
  nativeId: number | null;
  callback: () => void;
  delayMs: number;
  dueAt: number;
  deferred: boolean;
  /** Distinguish long poll loops from short UI/abort timeouts. */
  isPoll: boolean;
};

/**
 * Installs client-side SWR caching + visibility-aware poll pausing for a desktop `work-status`
 * WebView document.
 *
 * - Read-only external `GET` requests return cached `200 OK` JSON/text responses in <1ms.
 * - Stale hits immediately render cached data and revalidate in the background; when fresh
 *   data differs, the plugin's pending poll callback is nudged so DOM updates smoothly in place
 *   without flashing a loading state or firing a duplicate network request.
 * - While the popover is hidden (`visible = false`), long poll timers (>= 15s) are deferred
 *   instead of firing in the background; reopening resumes them and optionally revalidates
 *   in place if stale or after a completed turn.
 */
export function installWorkStatusSwr(options: WorkStatusSwrOptions) {
  const win = options.window;
  const pollThresholdMs = options.pollThresholdMs ?? DEFAULT_POLL_THRESHOLD_MS;
  const maxBodyChars = options.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS;
  const origFetch = typeof win.fetch === 'function' ? win.fetch.bind(win) : null;
  const origSetTimeout = win.setTimeout.bind(win);
  const origClearTimeout = win.clearTimeout.bind(win);

  const lifetime = new AbortController();
  const inflightRevalidate = new Map<string, Promise<void>>();
  const timers = new Map<number, TrackedTimer>();
  let nextTimerId = 1;
  let visible = true;
  let forceNetworkDepth = 0;
  let closed = false;

  const invokePollCallback = (timer: TrackedTimer, bypassCache: boolean) => {
    timers.delete(timer.id);
    if (timer.nativeId !== null) {
      origClearTimeout(timer.nativeId);
      timer.nativeId = null;
    }
    if (closed || !options.isCurrent()) return;
    if (bypassCache) forceNetworkDepth += 1;
    try {
      timer.callback();
    } finally {
      if (bypassCache) forceNetworkDepth -= 1;
    }
  };

  const nudgePollTimers = (bypassCache: boolean) => {
    if (closed || !visible || !options.isCurrent()) return;
    const pollTimers = [...timers.values()].filter(item => item.isPoll);
    for (const timer of pollTimers) {
      invokePollCallback(timer, bypassCache);
    }
  };

  const scheduleTrackedNative = (timer: TrackedTimer) => {
    const remaining = Math.max(0, timer.dueAt - Date.now());
    timer.nativeId = origSetTimeout(() => {
      timer.nativeId = null;
      if (!timers.has(timer.id)) return;
      if (!visible && timer.isPoll) {
        timer.deferred = true;
        return;
      }
      invokePollCallback(timer, timer.isPoll);
    }, remaining);
  };

  const wrappedSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]): number => {
    const delayMs = typeof timeout === 'number' && Number.isFinite(timeout) ? Math.max(0, timeout) : 0;
    const isPoll = delayMs >= pollThresholdMs;
    if (!isPoll) {
      return origSetTimeout(handler, timeout, ...args);
    }
    const callback = () => {
      if (typeof handler === 'function') {
        Reflect.apply(handler, win, args);
      }
    };
    const id = -(++nextTimerId);
    const timer: TrackedTimer = {
      id,
      nativeId: null,
      callback,
      delayMs,
      dueAt: Date.now() + delayMs,
      deferred: !visible,
      isPoll: true,
    };
    timers.set(id, timer);
    if (visible) {
      scheduleTrackedNative(timer);
    }
    return id;
  }) as typeof win.setTimeout;

  const wrappedClearTimeout = ((id?: number): void => {
    if (typeof id === 'number' && timers.has(id)) {
      const timer = timers.get(id)!;
      timers.delete(id);
      if (timer.nativeId !== null) origClearTimeout(timer.nativeId);
      return;
    }
    origClearTimeout(id);
  }) as typeof win.clearTimeout;

  const cacheIfEligible = async (key: string, response: Response): Promise<string | null> => {
    if (response.status !== 200) return null;
    const contentType = response.headers.get('content-type') ?? '';
    if (!CACHEABLE_MIME_RE.test(contentType)) return null;
    try {
      const body = await response.clone().text();
      if (closed || !options.isCurrent() || body.length > maxBodyChars) return null;
      await options.writeCache(key, { status: 200, contentType, body }).catch(() => {});
      return body;
    } catch {
      return null;
    }
  };

  const revalidateInBackground = (
    key: string,
    previousBody: string,
    input: RequestInfo | URL,
    init: RequestInit | undefined,
  ) => {
    if (!origFetch || closed || !options.isCurrent() || inflightRevalidate.has(key)) return;
    const nextInit: RequestInit = init ? { ...init, signal: lifetime.signal } : { signal: lifetime.signal };
    const task = (async () => {
      try {
        const res = await origFetch(input, nextInit);
        if (closed || !options.isCurrent()) return;
        const freshBody = await cacheIfEligible(key, res);
        if (freshBody !== null && freshBody !== previousBody && visible) {
          // Nudge the plugin's pending poll timer so it reads the newly written fresh cache
          // in <1ms without flashing loading state or issuing a duplicate network request.
          nudgePollTimers(false);
        }
      } catch {
        // Keep stale cached value untouched; never synthesize fake errors or empty data.
      }
    })();
    inflightRevalidate.set(key, task);
    void task.finally(() => {
      if (inflightRevalidate.get(key) === task) inflightRevalidate.delete(key);
    });
  };

  const wrappedFetch: typeof win.fetch | null = origFetch
    ? async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const cacheable = !closed && options.isCurrent()
          ? extractCacheableRequest(input, init, options.origin)
          : null;
        if (!cacheable) {
          return origFetch(input, init);
        }

        const bypassFresh = forceNetworkDepth > 0;
        if (!bypassFresh) {
          let hit: WorkStatusSwrHit | null = null;
          try {
            hit = await options.readCache(cacheable.key);
          } catch {
            hit = null;
          }
          if (init?.signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          if (hit) {
            if (hit.state === 'stale') {
              revalidateInBackground(cacheable.key, hit.body, input, init);
            }
            return makeCachedResponse(hit);
          }
        }

        const response = await origFetch(input, init);
        if (!closed && options.isCurrent()) {
          void cacheIfEligible(cacheable.key, response);
        }
        return response;
      }
    : null;

  win.setTimeout = wrappedSetTimeout;
  win.clearTimeout = wrappedClearTimeout;
  if (wrappedFetch) win.fetch = wrappedFetch;

  return {
    setVisible(nextVisible: boolean, revalidate = false) {
      if (closed) return;
      const wasVisible = visible;
      visible = nextVisible;
      if (!nextVisible) {
        for (const timer of timers.values()) {
          if (!timer.isPoll) continue;
          if (timer.nativeId !== null) {
            origClearTimeout(timer.nativeId);
            timer.nativeId = null;
          }
          timer.deferred = true;
        }
        return;
      }
      if (revalidate) {
        nudgePollTimers(true);
        return;
      }
      if (!wasVisible) {
        const now = Date.now();
        for (const timer of [...timers.values()]) {
          if (!timer.isPoll || !timer.deferred) continue;
          timer.deferred = false;
          if (now >= timer.dueAt) {
            invokePollCallback(timer, true);
          } else {
            scheduleTrackedNative(timer);
          }
        }
      }
    },

    close() {
      if (closed) return;
      closed = true;
      lifetime.abort();
      inflightRevalidate.clear();
      for (const timer of timers.values()) {
        if (timer.nativeId !== null) origClearTimeout(timer.nativeId);
      }
      timers.clear();
      win.setTimeout = origSetTimeout;
      win.clearTimeout = origClearTimeout;
      if (origFetch) win.fetch = origFetch;
    },
  };
}
