import { cleanup, effect, resource, signal, untracked } from 'nsh';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

export type GuiApp = { key: string; pluginId: string; title: string; icon?: string };

export type GuiAppsOwner = {
  list(signal: AbortSignal): Promise<{ apps: readonly GuiApp[]; enabledPluginCount: number; fileExtensions?: readonly string[] }>;
  open(key: string): Promise<void>;
  close(): Promise<void>;
};

export type GuiAppsSource = {
  enabledPluginCount(scope: RuntimeScope): number | undefined;
  createOwner(scope: RuntimeScope): GuiAppsOwner;
  /** Inputs besides the Host lease that change registered page titles, such as the locale. */
  catalogVariant?(): string;
  /** Device-durable catalog for the Host. Opening a page stays the authority that can disprove it. */
  cachedApps?(scope: RuntimeScope, variant: string): readonly GuiApp[] | undefined;
  remember?(scope: RuntimeScope, variant: string, catalog: { apps: readonly GuiApp[]; enabledPluginCount: number; fileExtensions?: readonly string[] }): void;
  forget?(scope: RuntimeScope): void;
};

type Catalog = {
  scope: RuntimeScope;
  owner?: GuiAppsOwner;
  selected?: string;
  presenting?: boolean;
  sheetDismissed?: boolean;
  cancelled?: boolean;
  closeFailed?: boolean;
  closing?: Promise<void>;
};
type CatalogState = { phase: 'loading' | 'error' } | { phase: 'ready'; apps: readonly GuiApp[] };

export type GuiAppsController = ReturnType<typeof createGuiAppsController>;

export function createGuiAppsController(input: {
  source: GuiAppsSource;
  scope: () => RuntimeScope | null;
  active: () => boolean;
}) {
  const catalog = signal<Catalog | null>(null);
  const sheetOpen = signal(false);
  const state = signal<CatalogState>({ phase: 'loading' });
  const request = signal<{ catalog: Catalog } | null>(null);
  // Like the Web GUI host, a confirmed catalog lives for its Host lease; reopening the sheet reuses it.
  const known = signal<{ scope: RuntimeScope; variant: string; apps: readonly GuiApp[] } | null>(null);
  const variant = () => input.source.catalogVariant?.() ?? '';
  const cached = (scope: RuntimeScope) => {
    const value = known(), current = variant();
    if (value && sameRuntimeScope(value.scope, scope) && value.variant === current) return value.apps;
    return input.source.cachedApps?.(scope, current);
  };
  let disposed = false;

  const current = (target: Catalog) => !disposed && !target.cancelled && catalog() === target
    && input.active() && sameRuntimeScope(input.scope(), target.scope);
  const entryVisible = () => {
    const scope = input.scope();
    return !!scope && (input.source.enabledPluginCount(scope) ?? 0) > 0;
  };

  resource(request, async (ticket, { signal }) => {
    const canPublish = () => !signal.aborted && request() === ticket && current(ticket.catalog);
    try {
      if (!canPublish()) return;
      const captured = untracked(variant);
      const owner = ticket.catalog.owner ??= input.source.createOwner(ticket.catalog.scope);
      const result = await owner.list(signal);
      if (!canPublish()) return;
      if (untracked(variant) === captured) {
        known.set({ scope: ticket.catalog.scope, variant: captured, apps: result.apps });
        input.source.remember?.(ticket.catalog.scope, captured, result);
      }
      state.set({ phase: 'ready', apps: result.apps });
    } catch {
      if (canPublish()) state.set({ phase: 'error' });
    }
  });

  const load = (target: Catalog) => {
    const apps = cached(target.scope);
    if (apps) { request.set(null); state.set({ phase: 'ready', apps }); return; }
    state.set({ phase: 'loading' });
    request.set({ catalog: target });
  };

  function dismiss(target: Catalog) {
    if (catalog() !== target) return;
    request.set(null);
    sheetOpen.set(false);
  }

  function retire(target: Catalog, next: 'dismiss' | 'error' | 'reload' = 'dismiss') {
    if (target.closing) return target.closing;
    target.presenting = false;
    target.selected = undefined;
    return target.closing = Promise.resolve().then(() => target.owner?.close()).then(() => {
      target.closeFailed = false;
      if (catalog() !== target || disposed) return;
      if (!current(target) || next === 'dismiss' || (next === 'reload' && !sheetOpen())) {
        if (target.sheetDismissed) catalog.set(null);
      } else if (next === 'reload') load(target);
      else { target.sheetDismissed = false; state.set({ phase: 'error' }); sheetOpen.set(true); }
    }, () => {
      target.closeFailed = true;
      if (current(target) && (next !== 'reload' || sheetOpen())) {
        target.sheetDismissed = false;
        state.set({ phase: 'error' });
        sheetOpen.set(true);
      }
    }).finally(() => { target.closing = undefined; });
  }

  function show() {
    const scope = input.scope();
    if (!scope || !input.active() || !entryVisible()) return;
    const previous = catalog();
    if (previous?.closeFailed && !sheetOpen() && !previous.closing) {
      void retire(previous).then(() => { if (!catalog()) show(); });
      return;
    }
    if (previous) return;
    const target = { scope };
    const apps = cached(scope);
    state.set(apps ? { phase: 'ready', apps } : { phase: 'loading' });
    catalog.set(target);
    sheetOpen.set(true);
  }

  async function onSheetClosed(target: Catalog) {
    if (catalog() !== target) return;
    target.sheetDismissed = true;
    if (!target.selected || !current(target)) {
      if (!target.closeFailed) void retire(target);
      return;
    }
    target.presenting = true;
    try {
      // A cached catalog skipped list(), so the page owner is created when a page is first chosen.
      target.owner ??= input.source.createOwner(target.scope);
      // The native page owner resolves open after its presented controller closes.
      await target.owner.open(target.selected);
      if (target.presenting) void retire(target);
    } catch {
      if (target.presenting) {
        // A failed page disproves the reused catalog; the retry reads the Host again.
        if (current(target)) {
          if (sameRuntimeScope(untracked(known)?.scope ?? null, target.scope)) known.set(null);
          input.source.forget?.(target.scope);
        }
        void retire(target, 'error');
      }
    }
  }

  function abandon(target: Catalog) {
    target.cancelled = true;
    dismiss(target);
    if (target.presenting) void retire(target);
  }

  effect(() => {
    const target = catalog();
    if (target && !current(target)) untracked(() => abandon(target));
  });
  cleanup(() => {
    disposed = true;
    const target = catalog();
    if (target) void retire(target);
  });

  return {
    catalog, sheetOpen, state, entryVisible, show,
    onSheetOpened(target: Catalog) {
      if (sheetOpen() && current(target) && state().phase === 'loading' && !request()) load(target);
    },
    onSheetClosed,
    dismiss,
    choose(target: Catalog, key: string) {
      const snapshot = state();
      if (target.selected || !sheetOpen() || !current(target) || snapshot.phase !== 'ready' || !snapshot.apps.some(app => app.key === key)) return;
      target.selected = key;
      dismiss(target);
    },
    retry(target: Catalog) {
      if (!sheetOpen() || !current(target) || state().phase !== 'error') return;
      if (target.closeFailed) {
        state.set({ phase: 'loading' });
        void retire(target, 'reload');
      } else load(target);
    },
  };
}
