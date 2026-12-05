import { colorScheme, locale, resource, signal, Storage, untracked } from 'nsh';
import { nativeAppearance } from './appearance';
import { createGuiAppsOwner } from './gui-plugin-native-context-factory';
import { readGuiAppCatalog } from './gui-plugin-preview';
import type { GuiApp, GuiAppsSource } from './gui-apps';
import { language, t } from './i18n';
import { id, record } from './model';
import { native } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app, captureHostOperation, epoch } from './state';

type DurableApps = { host: string; url: string; count?: number; catalog?: { variant: string; apps: readonly GuiApp[] } };
const durableKey = (host: string) => `gui-apps-v1:${host}`;

function readDurableApps(raw: string | null, host: string, url: string): DurableApps {
  const empty = { host, url };
  if (raw === null) return empty;
  try {
    const value = record(JSON.parse(raw)), catalog = record(value.catalog);
    if (value.url !== url || typeof value.count !== 'number' || !Number.isSafeInteger(value.count) || value.count < 0) return empty;
    if (typeof catalog.variant !== 'string' || !Array.isArray(catalog.apps)) return { ...empty, count: value.count };
    const { apps } = readGuiAppCatalog({ apps: catalog.apps, enabledPluginCount: value.count });
    return { ...empty, count: value.count, catalog: { variant: catalog.variant, apps } };
  } catch {
    return empty;
  }
}

export function createNativeGuiAppsSource(scope: () => RuntimeScope | null, active: () => boolean): GuiAppsSource {
  function createOwner(expectedHost: RuntimeScope) {
    const operation = captureHostOperation();
    const connection = app.connection();
    if (!connection) throw new Error('runtime_host_scope_stale');
    return createGuiAppsOwner({ expectedHost, appearance: nativeAppearance.current(),
      appearanceScope: { hostID: connection.id, generation: operation.generation, url: connection.url },
      systemMode: colorScheme(), locale: catalogLocale(), t,
      call: (method, args) => native(method, args, method === 'plugins.preview.present' && args.kind === 'page' ? { timeout: 0 } : undefined),
      identify: id, isCurrent: expected => operation.current() && sameRuntimeScope(expected, operation.scope),
    });
  }

  const catalogLocale = () => language() === 'system' ? locale() : language();
  // A confirmed count lasts for its Host lease. Returning home, switching tabs or resuming must not
  // repeat the offscreen plugin discovery; the first probe still waits for the visible home page.
  const confirmed = signal<{ scope: RuntimeScope; count: number } | null>(null);
  // Installed GUI plugins rarely change, so the device keeps the last confirmed count and catalog per
  // connection. A cold start shows the entry and catalog at once; a failed page open drops the catalog.
  const durable = signal<DurableApps | null>(null);
  const durableCurrent = () => {
    const value = durable(), connection = app.connection();
    return value && connection && value.host === connection.id && value.url === connection.url ? value : null;
  };
  const writeDurable = (next: DurableApps) => {
    durable.set(next);
    void Storage.setItem(durableKey(next.host), JSON.stringify({ url: next.url, count: next.count, ...(next.catalog ? { catalog: next.catalog } : {}) })).catch(() => {});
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
    const raw = await Storage.getItem(durableKey(host)).catch(() => null);
    const connection = app.connection();
    if (connection?.id === host && connection.url === url) durable.set(readDurableApps(raw, host, url));
  });

  resource(() => {
    const expected = scope(), connection = app.connection(), source = nativeAppearance.current()?.sourceHost;
    if (!expected || !connection || source?.hostID !== connection.id || source.url !== connection.url || source.generation !== epoch()) return null;
    const latest = untracked(confirmed);
    if (latest && sameRuntimeScope(latest.scope, expected)) return null;
    // Wait for the device record; a remembered positive count needs no offscreen discovery.
    const stored = durableCurrent();
    if (!stored || (stored.count ?? 0) > 0) return null;
    if (!active()) return null;
    return JSON.stringify([expected.hostID, expected.lease]);
  }, async (_key, { signal }) => {
    const expected = scope();
    if (!expected || !active() || signal.aborted) return;
    try {
      const count = await createOwner(expected).listEnabledPlugins(signal);
      if (signal.aborted) return;
      confirmed.set({ scope: expected, count });
      updateDurable(value => ({ host: value.host, url: value.url, count, ...(count > 0 && value.catalog ? { catalog: value.catalog } : {}) }));
    } catch {
      // An unconfirmed inventory cannot advertise the entry for this Host.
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
      confirmed.set({ scope: expected, count: catalog.enabledPluginCount });
      updateDurable(value => ({ host: value.host, url: value.url, count: catalog.enabledPluginCount,
        ...(catalog.enabledPluginCount > 0 ? { catalog: { variant, apps: catalog.apps } } : {}) }));
    },
    forget() {
      updateDurable(value => ({ host: value.host, url: value.url, ...(value.count === undefined ? {} : { count: value.count }) }));
    },
  };
}
