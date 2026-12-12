import { cleanup, colorScheme, effect, lifecycle, locale, resource, signal, Storage, untracked } from 'nsh';
import { nativeAppearance } from './appearance';
import { observeGuiPluginLiveRefresh } from './gui-live-refresh';
import { createGuiAppsOwner } from './gui-plugin-native-context-factory';
import { readGuiAppCatalog } from './gui-plugin-preview';
import { setProviderIcons } from './provider-icon-catalog';
import { primeGuiFileWhitelist, seedGuiFileWhitelist, setGuiFileWhitelist } from './gui-file-hints';
import type { GuiApp, GuiAppsSource } from './gui-apps';
import { language, t } from './i18n';
import { id, record } from './model';
import { native } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app, captureHostOperation, epoch } from './state';

type DurableApps = { host: string; url: string; count?: number; catalog?: { variant: string; apps: readonly GuiApp[] }; fileExtensions?: readonly string[] };
type CatalogResult = ReturnType<typeof readGuiAppCatalog>;
const durableKey = (host: string) => `gui-apps-v1:${host}`;

function readDurableApps(raw: string | null, host: string, url: string): DurableApps {
  const empty: DurableApps = { host, url };
  if (raw === null) return empty;
  try {
    const v = record(JSON.parse(raw)), cat = record(v.catalog);
    if (v.url !== url || typeof v.count !== 'number' || !Number.isSafeInteger(v.count) || v.count < 0) return empty;
    const hasCat = typeof cat.variant === 'string' && Array.isArray(cat.apps);
    const parsed = readGuiAppCatalog({ apps: hasCat ? cat.apps : [], enabledPluginCount: v.count, ...(Array.isArray(v.fileExtensions) ? { fileExtensions: v.fileExtensions } : {}) });
    return { ...empty, count: v.count, ...(hasCat ? { catalog: { variant: cat.variant as string, apps: parsed.apps } } : {}), ...(parsed.fileExtensions !== undefined ? { fileExtensions: parsed.fileExtensions } : {}) };
  } catch { return empty; }
}

export function createNativeGuiAppsSource(scope: () => RuntimeScope | null, active: () => boolean): GuiAppsSource {
  const appearanceWaiters = new Set<() => void>();
  effect(() => { nativeAppearance.current(); nativeAppearance.error(); app.runtimeScope(); lifecycle(); untracked(() => appearanceWaiters.forEach(fn => fn())); });
  cleanup(() => appearanceWaiters.clear());

  const catalogLocale = () => (language() === 'system' ? locale() : language());
  const matchesConn = (src: { hostID: string; url: string; generation: number } | undefined, c: { id: string; url: string }) => !!src && src.hostID === c.id && src.url === c.url;
  const isRebinding = (c: { id: string; url: string }, gen: number) => { const src = nativeAppearance.current()?.sourceHost; return matchesConn(src, c) && src!.generation < gen && !nativeAppearance.error(); };
  const captureCurrent = (expectedHost: RuntimeScope) => { const op = captureHostOperation(), conn = app.connection(); if (!conn || !op.current() || !sameRuntimeScope(expectedHost, op.scope)) throw new Error('runtime_host_scope_stale'); return { op, conn }; };
  const waitRebind = (expectedHost: RuntimeScope, op: ReturnType<typeof captureHostOperation>, conn: { id: string; url: string }, abortSignal?: AbortSignal): Promise<void> =>
    !isRebinding(conn, op.generation) ? Promise.resolve() : new Promise<void>((resolve, reject) => {
      const done = () => { appearanceWaiters.delete(check); abortSignal?.removeEventListener('abort', onAbort); clearTimeout(timer); };
      const onAbort = () => { done(); reject(new Error('aborted')); }, check = () => { if (abortSignal?.aborted) onAbort(); else if (!op.current() || !sameRuntimeScope(expectedHost, op.scope) || !isRebinding(conn, op.generation)) { done(); resolve(); } };
      const timer = setTimeout(() => { done(); resolve(); }, 3000);
      abortSignal?.addEventListener('abort', onAbort, { once: true }); appearanceWaiters.add(check); check();
    });
  const makeOwner = (expectedHost: RuntimeScope, op: ReturnType<typeof captureHostOperation>, conn: { id: string; url: string }) => createGuiAppsOwner({
    expectedHost, appearance: nativeAppearance.current(), appearanceScope: { hostID: conn.id, generation: op.generation, url: conn.url }, systemMode: colorScheme(), locale: catalogLocale(), t, identify: id,
    isCurrent: expected => op.current() && sameRuntimeScope(expected, op.scope), call: (method, args) => native(method, args, method === 'plugins.preview.present' && args.kind === 'page' ? { timeout: 0 } : undefined),
  });

  let inflight: { scope: RuntimeScope; variant: string; controller: AbortController; waiters: number; promise: Promise<CatalogResult> } | null = null;
  function listCatalog(expectedHost: RuntimeScope, variant: string, abortSignal: AbortSignal): Promise<CatalogResult> {
    if (abortSignal.aborted) return Promise.reject(new Error('aborted'));
    if (!inflight || !sameRuntimeScope(inflight.scope, expectedHost) || inflight.variant !== variant) {
      let cap: ReturnType<typeof captureCurrent>; try { cap = captureCurrent(expectedHost); } catch (err) { return Promise.reject(err); }
      const controller = new AbortController();
      const next = { scope: expectedHost, variant, controller, waiters: 0, promise: waitRebind(expectedHost, cap.op, cap.conn, controller.signal).then(() => makeOwner(expectedHost, cap.op, cap.conn).list(controller.signal)).finally(() => { if (inflight === next) inflight = null; }) };
      inflight = next;
    }
    const entry = inflight; entry.waiters++;
    return new Promise<CatalogResult>((resolve, reject) => {
      let settled = false;
      const release = () => { if (!settled) { settled = true; abortSignal.removeEventListener('abort', onAbort); if (--entry.waiters <= 0) entry.controller.abort(); } };
      const onAbort = () => { release(); reject(new Error('aborted')); };
      abortSignal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(res => { release(); resolve(res); }, err => { release(); reject(err); });
    });
  }

  const confirmed = signal<{ scope: RuntimeScope; count: number; catalogLoaded: boolean } | null>(null), durable = signal<DurableApps | null>(null);
  const liveRefresh = signal<{ scope: RuntimeScope; token: number } | null>(null);
  let alive = true, refreshSeq = 0, appliedRefreshToken = 0;
  cleanup(() => { alive = false; });
  observeGuiPluginLiveRefresh({
    scope,
    active: () => alive,
    onRefresh: target => {
      const token = ++refreshSeq;
      void native('plugins.preview.refresh', { expectedHost: target }).catch(() => {}).finally(() => {
        if (!alive || !sameRuntimeScope(target, untracked(scope))) return;
        liveRefresh.set({ scope: target, token });
      });
    },
  });
  const durableCurrent = () => { const v = durable(), c = app.connection(); return v && c && v.host === c.id && v.url === c.url ? v : null; };
  const updateDurable = (change: (v: DurableApps) => DurableApps) => { const v = untracked(durableCurrent); if (!v) return; const next = change(v); durable.set(next); const { host: _, ...persisted } = next; void Storage.setItem(durableKey(next.host), JSON.stringify(persisted)).catch(() => {}); };
  const knownCount = (expected: RuntimeScope, stored?: DurableApps | null) => { const l = untracked(confirmed); return l && sameRuntimeScope(l.scope, expected) ? l.count : stored?.count; };
  const commitCatalog = (expected: RuntimeScope, variant: string, catalog: CatalogResult) => {
    const extensions = catalog.fileExtensions ?? [];
    confirmed.set({ scope: expected, count: catalog.enabledPluginCount, catalogLoaded: true });
    setGuiFileWhitelist(expected.hostID, extensions);
    setProviderIcons(expected, app.runtimeScope, catalog.providerIcons);
    updateDurable(({ host, url }) => ({ host, url, count: catalog.enabledPluginCount, fileExtensions: extensions, ...(catalog.enabledPluginCount > 0 ? { catalog: { variant, apps: catalog.apps } } : {}) }));
  };
  resource(() => { const c = app.connection(); return c ? JSON.stringify([c.id, c.url]) : null; }, async key => {
    const [host, url] = JSON.parse(key) as [string, string]; void primeGuiFileWhitelist(host);
    const raw = await Storage.getItem(durableKey(host)).catch(() => null), c = app.connection();
    if (c?.id === host && c.url === url) { const parsed = readDurableApps(raw, host, url); durable.set(parsed); if (parsed.fileExtensions !== undefined) seedGuiFileWhitelist(host, parsed.fileExtensions); }
  });
  resource(() => {
    const expected = scope(), c = app.connection(), src = nativeAppearance.current()?.sourceHost;
    if (!expected || !c || !matchesConn(src, c) || src!.generation !== epoch()) return null;
    const latest = untracked(confirmed), pending = liveRefresh();
    const needsInitial = !latest || !sameRuntimeScope(latest.scope, expected) || (latest.count !== 0 && !latest.catalogLoaded);
    const liveToken = pending && sameRuntimeScope(pending.scope, expected) && pending.token > appliedRefreshToken ? pending.token : 0;
    return (needsInitial || liveToken > 0) && durableCurrent() && active() ? JSON.stringify([expected.hostID, expected.lease, liveToken]) : null;
  }, async (key, { signal: abortSignal }) => {
    const [, , liveToken] = JSON.parse(key) as [string, string, number];
    const expected = scope(), stored = untracked(durableCurrent); if (!expected || !active() || abortSignal.aborted || !stored) return;
    const isHotRefresh = liveToken > 0;
    if (isHotRefresh) appliedRefreshToken = Math.max(appliedRefreshToken, liveToken);
    try {
      let count = isHotRefresh ? undefined : knownCount(expected, stored);
      if (count === undefined || count === 0) {
        const op = captureHostOperation(), conn = app.connection(); if (!conn) throw new Error('runtime_host_scope_stale');
        count = await makeOwner(expected, op, conn).listEnabledPlugins(abortSignal); if (abortSignal.aborted) return;
        confirmed.set({ scope: expected, count, catalogLoaded: count === 0 });
        if (count === 0) { commitCatalog(expected, '', { apps: [], enabledPluginCount: 0 }); return; }
        updateDurable(v => ({ ...v, count }));
      }
      const variant = untracked(catalogLocale), result = await listCatalog(expected, variant, abortSignal); if (!abortSignal.aborted) commitCatalog(expected, variant, result);
    } catch { if (!abortSignal.aborted && !isHotRefresh) { const fallbackCount = knownCount(expected, stored); if (fallbackCount !== undefined) confirmed.set({ scope: expected, count: fallbackCount, catalogLoaded: true }); } }
  });
  return {
    catalogVariant: catalogLocale, remember: commitCatalog,
    createOwner(expectedHost) {
      const { op, conn } = captureCurrent(expectedHost), closeController = new AbortController(); let realOwner: ReturnType<typeof makeOwner> | undefined, closed = false;
      return { list: abortSignal => listCatalog(expectedHost, untracked(catalogLocale), abortSignal), async open(key) { await waitRebind(expectedHost, op, conn, closeController.signal); if (closed || !op.current() || !sameRuntimeScope(expectedHost, op.scope)) throw new Error('runtime_host_scope_stale'); return (realOwner ??= makeOwner(expectedHost, op, conn)).open(key); }, async close() { closed = true; closeController.abort(); await realOwner?.close(); } };
    },
    enabledPluginCount: expected => { const l = confirmed(); return l && sameRuntimeScope(l.scope, expected) ? l.count : durableCurrent()?.count; },
    cachedApps: (_expected, variant) => { const c = durableCurrent()?.catalog; return c?.variant === variant ? c.apps : undefined; },
    forget: () => updateDurable(({ host, url, count, fileExtensions }) => ({ host, url, ...(count === undefined ? {} : { count }), ...(fileExtensions !== undefined ? { fileExtensions } : {}) })),
  };
}
