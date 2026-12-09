import { cleanup, effect, resource, untracked } from 'nsh';
import { createStore } from './kit/store';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

export type GuiApp = { key: string; pluginId: string; title: string; icon?: string };
type CatalogPayload = { apps: readonly GuiApp[]; enabledPluginCount: number; fileExtensions?: readonly string[] };
export type GuiAppsOwner = { list(signal: AbortSignal): Promise<CatalogPayload>; open(key: string): Promise<void>; close(): Promise<void> };
export type GuiAppsSource = {
  enabledPluginCount(scope: RuntimeScope): number | undefined; createOwner(scope: RuntimeScope): GuiAppsOwner;
  catalogVariant?(): string; cachedApps?(scope: RuntimeScope, variant: string): readonly GuiApp[] | undefined;
  remember?(scope: RuntimeScope, variant: string, catalog: CatalogPayload): void; forget?(scope: RuntimeScope): void;
};
type Catalog = { scope: RuntimeScope; hostKey?: string | null; owner?: GuiAppsOwner; selected?: string; presenting?: boolean; sheetDismissed?: boolean; cancelled?: boolean; closeFailed?: boolean; closing?: Promise<void> };
type CatalogState = { phase: 'loading' | 'error' } | { phase: 'ready'; apps: readonly GuiApp[] };
export type GuiAppsController = ReturnType<typeof createGuiAppsController>;
const isStaleError = (c: unknown) => ['stale', 'runtime_host_scope_stale', 'runtime_background'].includes(c instanceof Error ? c.message : typeof c === 'string' ? c : '');

export function createGuiAppsController(input: { source: GuiAppsSource; scope: () => RuntimeScope | null; active: () => boolean; hostKey?: () => string | null }) {
  const [store, setStore] = createStore({ catalog: null as Catalog | null, sheetOpen: false, state: { phase: 'loading' } as CatalogState, request: null as { catalog: Catalog } | null, known: null as { scope: RuntimeScope; variant: string; apps: readonly GuiApp[] } | null });
  let alive = true, resumablePage: { hostKey: string; key: string; suspendedScope?: RuntimeScope } | null = null;
  const variant = () => input.source.catalogVariant?.() ?? '', hostKeyNow = () => untracked(() => input.hostKey?.() ?? null);
  const cached = (scope: RuntimeScope) => { const k = store.known(), v = variant(); return k && sameRuntimeScope(k.scope, scope) && k.variant === v ? k.apps : input.source.cachedApps?.(scope, v); };
  const current = (t: Catalog) => alive && !t.cancelled && store.catalog() === t && input.active() && sameRuntimeScope(input.scope(), t.scope);
  const entryVisible = () => { const s = input.scope(); return !!s && (input.source.enabledPluginCount(s) ?? 0) > 0; };
  const saveResumable = (t: Catalog, withScope = false) => (!t.selected || !t.hostKey || hostKeyNow() !== t.hostKey ? false : (resumablePage = { hostKey: t.hostKey, key: t.selected, ...(withScope && current(t) ? { suspendedScope: t.scope } : {}) }, true));

  resource(store.request, async (ticket, { signal }) => {
    const ok = () => !signal.aborted && store.request() === ticket && current(ticket.catalog);
    try {
      if (!ok()) return;
      const v = untracked(variant), res = await (ticket.catalog.owner ??= input.source.createOwner(ticket.catalog.scope)).list(signal);
      if (!ok()) return;
      if (untracked(variant) === v) { setStore('known', { scope: ticket.catalog.scope, variant: v, apps: res.apps }); input.source.remember?.(ticket.catalog.scope, v, res); }
      setStore('state', { phase: 'ready', apps: res.apps });
    } catch { if (ok()) setStore('state', { phase: 'error' }); }
  });

  const load = (t: Catalog) => { const apps = cached(t.scope); setStore(apps ? { request: null, state: { phase: 'ready', apps } } : { state: { phase: 'loading' }, request: { catalog: t } }); };
  const dismiss = (t: Catalog) => { if (store.catalog() === t) setStore({ request: null, sheetOpen: false }); }, reopenError = (t: Catalog) => { t.sheetDismissed = false; setStore({ state: { phase: 'error' }, sheetOpen: true }); };
  const retire = (t: Catalog, next: 'dismiss' | 'error' | 'reload' = 'dismiss') => t.closing ?? (t.presenting = false, t.selected = undefined, t.closing = Promise.resolve().then(() => t.owner?.close()).then(() => {
    t.closeFailed = false;
    if (store.catalog() !== t || !alive) return;
    if (!current(t) || next === 'dismiss' || (next === 'reload' && !store.sheetOpen())) { if (t.sheetDismissed) setStore('catalog', null); }
    else if (next === 'reload') load(t); else reopenError(t);
  }, () => { t.closeFailed = true; if (current(t) && (next !== 'reload' || store.sheetOpen())) reopenError(t); }).finally(() => { t.closing = undefined; }));

  function show() {
    const scope = input.scope(); if (!scope || !input.active() || !entryVisible()) return;
    resumablePage = null; const prev = store.catalog();
    if (prev?.closeFailed && !store.sheetOpen() && !prev.closing) { void retire(prev).then(() => { if (!store.catalog()) show(); }); return; }
    if (prev) return;
    const apps = cached(scope); setStore({ state: apps ? { phase: 'ready', apps } : { phase: 'loading' }, catalog: { scope, hostKey: hostKeyNow() }, sheetOpen: true });
  }
  async function presentPage(t: Catalog) {
    if (!t.selected || !current(t)) { if (!t.closeFailed) void retire(t); return; }
    t.presenting = true;
    try { await (t.owner ??= input.source.createOwner(t.scope)).open(t.selected); if (t.presenting) void retire(t); }
    catch (cause) {
      if (!t.presenting) return;
      if (isStaleError(cause) && saveResumable(t, true)) { t.cancelled = true; void retire(t); return; }
      if (current(t)) { if (sameRuntimeScope(untracked(store.known)?.scope ?? null, t.scope)) setStore('known', null); input.source.forget?.(t.scope); }
      void retire(t, 'error');
    }
  }

  effect(() => { const t = store.catalog(); if (t && !current(t)) untracked(() => { if (t.presenting) saveResumable(t); t.cancelled = true; dismiss(t); if (t.presenting) void retire(t); }); });
  effect(() => {
    const t = store.catalog(), open = store.sheetOpen(), v = variant();
    if (!t || !open) return;
    const updated = input.source.cachedApps?.(t.scope, v);
    if (!updated) return;
    untracked(() => {
      if (!current(t)) return;
      const prev = store.known();
      if (prev && sameRuntimeScope(prev.scope, t.scope) && prev.variant === v && prev.apps === updated) return;
      setStore({ known: { scope: t.scope, variant: v, apps: updated }, state: { phase: 'ready', apps: updated } });
    });
  });
  effect(() => {
    const hostKey = input.hostKey?.() ?? null, active = input.active(), nextScope = input.scope(), cur = store.catalog();
    untracked(() => {
      if (!resumablePage) return;
      if (!hostKey || hostKey !== resumablePage.hostKey) { resumablePage = null; return; }
      if (resumablePage.suspendedScope) { if (!active || !nextScope || !sameRuntimeScope(nextScope, resumablePage.suspendedScope)) resumablePage.suspendedScope = undefined; else return; }
      if (!active || !nextScope || cur) return;
      const { key } = resumablePage; resumablePage = null; const t: Catalog = { scope: nextScope, hostKey, selected: key, sheetDismissed: true }; setStore('catalog', t); void presentPage(t);
    });
  });
  cleanup(() => { alive = false; resumablePage = null; const t = store.catalog(); if (t) void retire(t); });
  return {
    catalog: store.catalog, sheetOpen: store.sheetOpen, state: store.state, entryVisible, show, dismiss,
    onSheetOpened: (t: Catalog) => { if (store.sheetOpen() && current(t) && store.state().phase === 'loading' && !store.request()) load(t); },
    onSheetClosed: async (t: Catalog) => { if (store.catalog() === t) { t.sheetDismissed = true; await presentPage(t); } },
    choose: (t: Catalog, key: string) => { const s = store.state(); if (!t.selected && store.sheetOpen() && current(t) && s.phase === 'ready' && s.apps.some(a => a.key === key)) { t.selected = key; dismiss(t); } },
    retry: (t: Catalog) => { if (store.sheetOpen() && current(t) && store.state().phase === 'error') { if (t.closeFailed) { setStore('state', { phase: 'loading' }); void retire(t, 'reload'); } else load(t); } },
  };
}
