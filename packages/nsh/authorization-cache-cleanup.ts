export type CleanupBridge = { ready(): Promise<{ owner: string; tickets: string[] }>; list(owner: string): Promise<string[]>; claim(owner: string, ticket: string): Promise<{ connectionID: string; authorizationID: string }>; ack(owner: string, ticket: string): Promise<void> };

/** Validate the untyped host boundary; absent handlers/responses are never success. */
export function authorizationCacheCleanupBridge(call: (name: string, body: Record<string, unknown>) => Promise<unknown>): CleanupBridge & { retry(): Promise<void> } {
  const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
  // Desktop SSH connections use `ssh:<hostId>` where hostId matches desktop-ssh-core validation (1–255 non-whitespace, non-control chars).
  const connectionId = (v: unknown): v is string => {
    if (id(v)) return true;
    if (typeof v !== 'string' || !v.startsWith('ssh:') || v.length <= 4 || v.length > 259 || /\s/.test(v)) return false;
    for (let i = 4; i < v.length; i++) { const code = v.charCodeAt(i); if (code <= 0x20 || code === 0x7f) return false; }
    return true;
  };
  const obj = (v: unknown, keys: string[]): Record<string, unknown> => { if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length !== keys.length || !keys.every(k => Object.hasOwn(v, k))) throw Error('authorization-cache-invalid-response'); return v as Record<string, unknown>; };
  const tickets = (v: unknown): string[] => { if (!Array.isArray(v) || !v.every(id) || new Set(v).size !== v.length) throw Error('authorization-cache-invalid-tickets'); return v; };
  const confirm = async (name: string, body: Record<string, unknown>) => { if (await call(name, body) !== true) throw Error('authorization-cache-unconfirmed'); };
  return {
    async ready() { const v = obj(await call('authorization.cache.ready', {}), ['owner', 'tickets']); if (!id(v.owner)) throw Error('authorization-cache-invalid-owner'); return { owner: v.owner, tickets: tickets(v.tickets) }; },
    list: async owner => tickets(await call('authorization.cache.list', { owner })),
    async claim(owner, ticket) { const v = obj(await call('authorization.cache.claim', { owner, ticket }), ['connectionID', 'authorizationID']); if (!connectionId(v.connectionID) || !id(v.authorizationID)) throw Error('authorization-cache-invalid-identity'); return { connectionID: v.connectionID, authorizationID: v.authorizationID }; },
    ack: (owner, ticket) => confirm('authorization.cache.ack', { owner, ticket }),
    retry: () => confirm('authorization.cache.retry', {}),
  };
}

/** Install once beside the singleton history cache. Native issues all identities and tickets. */
export function createAuthorizationCacheCleanup(bridge: CleanupBridge, retire: (connectionID: string, authorizationID: string) => Promise<void>, alive = () => true) {
  let owner: string | undefined, flight: Promise<{ completed: string[]; failed: string[] }> | undefined;
  async function sweep() {
    const tickets = owner === undefined ? (({ owner: o, tickets: t }) => (owner = o, t))(await bridge.ready()) : await bridge.list(owner);
    const completed: string[] = [], failed: string[] = [];
    for (const ticket of tickets) {
      if (!alive()) break;
      try {
        const identity = await bridge.claim(owner!, ticket); if (!alive()) break;
        await retire(identity.connectionID, identity.authorizationID); if (!alive()) break;
        await bridge.ack(owner!, ticket); completed.push(ticket);
      } catch { failed.push(ticket); }
    }
    return { completed, failed };
  }
  return { run: () => (flight ??= sweep().finally(() => { flight = undefined; })) };
}

export type AuthorizationCacheCleanupState = { ready: boolean; busy: boolean; failed: boolean };
export type AuthorizationCacheCleanupRootOptions = { bridge: CleanupBridge & { retry(): Promise<void> }; retire(connectionID: string, authorizationID: string): Promise<void>; subscribe(callback: () => void): () => void; onReady(): void; onState(state: AuthorizationCacheCleanupState): void };

/** Pure lifecycle owner: tips coalesce into one extra pass, failures never start a timer. */
export function createAuthorizationCacheCleanupRoot(options: AuthorizationCacheCleanupRootOptions) {
  let alive = true, ready = false, dirty = false, started = false, retryNative = false, nativeFailed = false, stop: (() => void) | undefined, flight: Promise<void> | undefined;
  const cleanup = createAuthorizationCacheCleanup(options.bridge, options.retire, () => alive);
  const publish = (busy: boolean, failed: boolean) => { if (alive) options.onState({ ready, busy, failed: failed || nativeFailed }); };
  async function drain() {
    publish(true, false); let failed = false;
    do {
      dirty = false;
      try {
        const result = await cleanup.run(); if (!alive) return;
        failed = result.failed.length > 0;
        // An empty follow-up pass must not request another native retry/event forever.
        if (result.completed.length || retryNative) { retryNative = false; try { await options.bridge.retry(); nativeFailed = false; } catch { nativeFailed = true; } }
      } catch { failed = true; }
    } while (alive && dirty);
    if (!alive) return;
    if (!failed && !ready) { ready = true; options.onReady(); }
    publish(false, failed);
  }
  function request(nativeRetry = false): Promise<void> {
    if (!alive) return Promise.resolve();
    retryNative ||= nativeRetry; dirty = true;
    if (flight) return flight;
    // Reserve the flight before running user callbacks or bridge functions.
    return (flight = Promise.resolve().then(drain).finally(() => {
      flight = undefined;
      // A tip can arrive after drain's final synchronous check but before finally.
      if (alive && dirty) return request();
    }));
  }
  return {
    start() { if (!alive) return Promise.resolve(); if (!started) { started = true; stop = options.subscribe(() => { void request(); }); } return request(true); },
    retry: () => request(true),
    dispose() { alive = false; dirty = false; stop?.(); stop = undefined; },
  };
}
