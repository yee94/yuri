import { cleanup, colorScheme, effect, lifecycle, locale, resource, signal, Storage, untracked } from 'nsh';
import { nativeAppearance } from './appearance';
import { createGuiAppsOwner } from './gui-plugin-native-context-factory';
import { readGuiAppCatalog } from './gui-plugin-preview';
import { primeGuiFileWhitelist, seedGuiFileWhitelist, setGuiFileWhitelist } from './gui-file-hints';
import type { GuiApp, GuiAppsSource } from './gui-apps';
import { language, t } from './i18n';
import { id, record } from './model';
import { native } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app, captureHostOperation, epoch } from './state';

type DurableApps = {
  host: string;
  url: string;
  count?: number;
  catalog?: { variant: string; apps: readonly GuiApp[] };
  fileExtensions?: readonly string[];
};
type CatalogResult = { apps: readonly GuiApp[]; enabledPluginCount: number; fileExtensions?: readonly string[] };
const durableKey = (host: string) => `gui-apps-v1:${host}`;

function readDurableApps(raw: string | null, host: string, url: string): DurableApps {
  const empty = { host, url };
  if (raw === null) return empty;
  try {
    const value = record(JSON.parse(raw)), catalog = record(value.catalog);
    if (value.url !== url || typeof value.count !== 'number' || !Number.isSafeInteger(value.count) || value.count < 0) return empty;
    const rawExtensions = Array.isArray(value.fileExtensions) ? value.fileExtensions : undefined;
    const hasCatalog = typeof catalog.variant === 'string' && Array.isArray(catalog.apps);
    const parsed = readGuiAppCatalog({
      apps: hasCatalog ? catalog.apps : [],
      enabledPluginCount: value.count,
      ...(rawExtensions !== undefined ? { fileExtensions: rawExtensions } : {}),
    });
    return {
      ...empty,
      count: value.count,
      ...(hasCatalog ? { catalog: { variant: catalog.variant as string, apps: parsed.apps } } : {}),
      ...(parsed.fileExtensions !== undefined ? { fileExtensions: parsed.fileExtensions } : {}),
    };
  } catch {
    return empty;
  }
}

export function createNativeGuiAppsSource(scope: () => RuntimeScope | null, active: () => boolean): GuiAppsSource {
  const appearanceWaiters = new Set<() => void>();
  effect(() => {
    nativeAppearance.current();
    nativeAppearance.error();
    app.runtimeScope();
    lifecycle();
    untracked(() => { appearanceWaiters.forEach(notify => notify()); });
  });
  cleanup(() => { appearanceWaiters.clear(); });

  function appearanceRebindingFor(connection: { id: string; url: string }, generation: number) {
    const source = nativeAppearance.current()?.sourceHost;
    return !!source && source.hostID === connection.id && source.url === connection.url
      && source.generation < generation && !nativeAppearance.error();
  }

  function waitForAppearanceRebind(
    expectedHost: RuntimeScope,
    operation: ReturnType<typeof captureHostOperation>,
    connection: { id: string; url: string },
    signal?: AbortSignal,
  ): Promise<void> {
    if (!appearanceRebindingFor(connection, operation.generation)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        appearanceWaiters.delete(check);
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
      };
      const onAbort = () => { done(); reject(new Error('aborted')); };
      const check = () => {
        if (signal?.aborted) { onAbort(); return; }
        if (!operation.current() || !sameRuntimeScope(expectedHost, operation.scope) || !appearanceRebindingFor(connection, operation.generation)) {
          done(); resolve();
        }
      };
      const timer = setTimeout(() => { done(); resolve(); }, 3000);
      signal?.addEventListener('abort', onAbort, { once: true });
      appearanceWaiters.add(check);
      check();
    });
  }

  function rawCreateOwnerFrom(expectedHost: RuntimeScope, operation: ReturnType<typeof captureHostOperation>, connection: { id: string; url: string }) {
    return createGuiAppsOwner({ expectedHost, appearance: nativeAppearance.current(),
      appearanceScope: { hostID: connection.id, generation: operation.generation, url: connection.url },
      systemMode: colorScheme(), locale: catalogLocale(), t,
      call: (method, args) => native(method, args, method === 'plugins.preview.present' && args.kind === 'page' ? { timeout: 0 } : undefined),
      identify: id, isCurrent: expected => operation.current() && sameRuntimeScope(expected, operation.scope),
    });
  }

  function rawCreateOwner(expectedHost: RuntimeScope) {
    const operation = captureHostOperation();
    const connection = app.connection();
    if (!connection) throw new Error('runtime_host_scope_stale');
    return rawCreateOwnerFrom(expectedHost, operation, connection);
  }

  type InflightCatalog = {
    scope: RuntimeScope;
    variant: string;
    controller: AbortController;
    waiters: number;
    promise: Promise<CatalogResult>;
  };
  let inflightCatalog: InflightCatalog | null = null;

  // Share a single in-flight full catalog probe between startup preload and an interactive Apps sheet open.
  function listCatalog(expectedHost: RuntimeScope, variant: string, signal: AbortSignal): Promise<CatalogResult> {
    if (signal.aborted) return Promise.reject(new Error('aborted'));
    let entry = inflightCatalog;
    if (!entry || !sameRuntimeScope(entry.scope, expectedHost) || entry.variant !== variant) {
      const controller = new AbortController();
      const operation = captureHostOperation();
      const connection = app.connection();
      if (!connection || !operation.current() || !sameRuntimeScope(expectedHost, operation.scope)) {
        return Promise.reject(new Error('runtime_host_scope_stale'));
      }
      const next: InflightCatalog = {
        scope: expectedHost,
        variant,
        controller,
        waiters: 0,
        promise: waitForAppearanceRebind(expectedHost, operation, connection, controller.signal)
          .then(() => rawCreateOwnerFrom(expectedHost, operation, connection).list(controller.signal))
          .finally(() => {
            if (inflightCatalog === next) inflightCatalog = null;
          }),
      };
      inflightCatalog = next;
      entry = next;
    }
    const activeEntry = entry;
    activeEntry.waiters++;
    return new Promise<CatalogResult>((resolve, reject) => {
      let settled = false;
      const release = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (--activeEntry.waiters <= 0) activeEntry.controller.abort();
      };
      const onAbort = () => { release(); reject(new Error('aborted')); };
      signal.addEventListener('abort', onAbort, { once: true });
      activeEntry.promise.then(
        result => { release(); resolve(result); },
        error => { release(); reject(error); },
      );
    });
  }

  function createOwner(expectedHost: RuntimeScope) {
    const operation = captureHostOperation();
    const connection = app.connection();
    if (!connection || !operation.current() || !sameRuntimeScope(expectedHost, operation.scope)) {
      throw new Error('runtime_host_scope_stale');
    }
    let realOwner: ReturnType<typeof rawCreateOwnerFrom> | undefined;
    let closed = false;
    const closeController = new AbortController();
    return {
      list: (signal: AbortSignal) => listCatalog(expectedHost, untracked(catalogLocale), signal),
      async open(key: string) {
        await waitForAppearanceRebind(expectedHost, operation, connection, closeController.signal);
        if (closed || !operation.current() || !sameRuntimeScope(expectedHost, operation.scope)) {
          throw new Error('runtime_host_scope_stale');
        }
        realOwner ??= rawCreateOwnerFrom(expectedHost, operation, connection);
        return realOwner.open(key);
      },
      async close() {
        closed = true;
        closeController.abort();
        await realOwner?.close();
      },
    };
  }

  const catalogLocale = () => language() === 'system' ? locale() : language();
  // A confirmed count and catalog preload last for the Host lease. Returning home, switching tabs
  // or resuming must not repeat offscreen plugin discovery; the first probe waits for the visible home page.
  const confirmed = signal<{ scope: RuntimeScope; count: number; catalogLoaded: boolean } | null>(null);
  // Installed GUI plugins rarely change, so the device keeps the last confirmed count, catalog and
  // file extension whitelist per connection. Cold start populates them at once; a failed page open drops the catalog.
  const durable = signal<DurableApps | null>(null);
  const durableCurrent = () => {
    const value = durable(), connection = app.connection();
    return value && connection && value.host === connection.id && value.url === connection.url ? value : null;
  };
  const writeDurable = (next: DurableApps) => {
    durable.set(next);
    void Storage.setItem(durableKey(next.host), JSON.stringify({
      url: next.url,
      count: next.count,
      ...(next.catalog ? { catalog: next.catalog } : {}),
      ...(next.fileExtensions !== undefined ? { fileExtensions: next.fileExtensions } : {}),
    })).catch(() => {});
  };
  const updateDurable = (change: (value: DurableApps) => DurableApps) => {
    const value = untracked(durableCurrent);
    if (value) writeDurable(change(value));
  };

  resource(() => {
    const connection = app.connection();
    return connection ? JSON.stringify([connection.id, connection.url]) : null;
  }, async key => {
    const [host, url] = JSON.parse(key) as [string, string];
    void primeGuiFileWhitelist(host);
    const raw = await Storage.getItem(durableKey(host)).catch(() => null);
    const connection = app.connection();
    if (connection?.id === host && connection.url === url) {
      const parsed = readDurableApps(raw, host, url);
      durable.set(parsed);
      if (parsed.fileExtensions !== undefined) seedGuiFileWhitelist(host, parsed.fileExtensions);
    }
  });

  resource(() => {
    const expected = scope(), connection = app.connection(), source = nativeAppearance.current()?.sourceHost;
    if (!expected || !connection || source?.hostID !== connection.id || source.url !== connection.url || source.generation !== epoch()) return null;
    const latest = untracked(confirmed);
    if (latest && sameRuntimeScope(latest.scope, expected) && (latest.count === 0 || latest.catalogLoaded)) return null;
    const stored = durableCurrent();
    if (!stored) return null;
    if (!active()) return null;
    return JSON.stringify([expected.hostID, expected.lease]);
  }, async (_key, { signal }) => {
    const expected = scope();
    if (!expected || !active() || signal.aborted) return;
    const stored = untracked(durableCurrent);
    if (!stored) return;
    try {
      const latest = untracked(confirmed);
      let count = latest && sameRuntimeScope(latest.scope, expected) ? latest.count : stored.count;
      if (count === undefined || count === 0) {
        count = await rawCreateOwner(expected).listEnabledPlugins(signal);
        if (signal.aborted) return;
        confirmed.set({ scope: expected, count, catalogLoaded: count === 0 });
        if (count === 0) {
          setGuiFileWhitelist(expected.hostID, []);
          updateDurable(value => ({ host: value.host, url: value.url, count: 0, fileExtensions: [] }));
          return;
        }
        updateDurable(value => ({
          host: value.host, url: value.url, count,
          ...(value.catalog ? { catalog: value.catalog } : {}),
          ...(value.fileExtensions !== undefined ? { fileExtensions: value.fileExtensions } : {}),
        }));
      }
      // Preload enabled GUI plugins once per Host lease to populate the file whitelist and apps catalog.
      const variant = untracked(catalogLocale);
      const result = await listCatalog(expected, variant, signal);
      if (signal.aborted) return;
      const extensions = result.fileExtensions ?? [];
      confirmed.set({ scope: expected, count: result.enabledPluginCount, catalogLoaded: true });
      setGuiFileWhitelist(expected.hostID, extensions);
      updateDurable(value => ({
        host: value.host, url: value.url, count: result.enabledPluginCount,
        fileExtensions: extensions,
        ...(result.enabledPluginCount > 0 ? { catalog: { variant, apps: result.apps } } : {}),
      }));
    } catch {
      // Unconfirmed preload keeps any durably cached whitelist (or empty on cold start),
      // so ordinary files always open natively without blocking.
      if (!signal.aborted) {
        const latest = untracked(confirmed);
        const fallbackCount = latest && sameRuntimeScope(latest.scope, expected) ? latest.count : stored.count;
        if (fallbackCount !== undefined) confirmed.set({ scope: expected, count: fallbackCount, catalogLoaded: true });
      }
    }
  });

  return {
    createOwner,
    catalogVariant: catalogLocale,
    enabledPluginCount(expected) {
      const latest = confirmed();
      if (latest && sameRuntimeScope(latest.scope, expected)) return latest.count;
      return durableCurrent()?.count;
    },
    cachedApps(_expected, variant) {
      const catalog = durableCurrent()?.catalog;
      return catalog?.variant === variant ? catalog.apps : undefined;
    },
    remember(expected, variant, catalog) {
      const extensions = catalog.fileExtensions ?? [];
      confirmed.set({ scope: expected, count: catalog.enabledPluginCount, catalogLoaded: true });
      setGuiFileWhitelist(expected.hostID, extensions);
      updateDurable(value => ({
        host: value.host, url: value.url, count: catalog.enabledPluginCount,
        fileExtensions: extensions,
        ...(catalog.enabledPluginCount > 0 ? { catalog: { variant, apps: catalog.apps } } : {}),
      }));
    },
    forget() {
      updateDurable(value => ({
        host: value.host, url: value.url,
        ...(value.count === undefined ? {} : { count: value.count }),
        ...(value.fileExtensions !== undefined ? { fileExtensions: value.fileExtensions } : {}),
      }));
    },
  };
}
