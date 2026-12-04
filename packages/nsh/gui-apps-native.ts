import { colorScheme, locale, resource, signal, untracked } from 'nsh';
import { nativeAppearance } from './appearance';
import { createGuiAppsOwner } from './gui-plugin-native-context-factory';
import type { GuiAppsSource } from './gui-apps';
import { language, t } from './i18n';
import { id } from './model';
import { native } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app, captureHostOperation, epoch } from './state';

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
  resource(() => {
    const expected = scope(), connection = app.connection(), source = nativeAppearance.current()?.sourceHost;
    if (!expected || !connection || source?.hostID !== connection.id || source.url !== connection.url || source.generation !== epoch()) return null;
    const latest = untracked(confirmed);
    if (latest && sameRuntimeScope(latest.scope, expected)) return null;
    if (!active()) return null;
    return JSON.stringify([expected.hostID, expected.lease]);
  }, async (_key, { signal }) => {
    const expected = scope();
    if (!expected || !active() || signal.aborted) return;
    try {
      const count = await createOwner(expected).listEnabledPlugins(signal);
      if (!signal.aborted) confirmed.set({ scope: expected, count });
    } catch {
      // An unconfirmed inventory cannot advertise the entry for this Host.
    }
  });

  return {
    createOwner,
    catalogVariant: catalogLocale,
    enabledPluginCount(expected) {
      const latest = confirmed();
      return latest && sameRuntimeScope(latest.scope, expected) ? latest.count : undefined;
    },
  };
}
