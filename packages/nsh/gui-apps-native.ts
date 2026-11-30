import { colorScheme, locale, resource } from 'nsh';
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
      systemMode: colorScheme(), locale: language() === 'system' ? locale() : language(), t,
      call: native, identify: id, isCurrent: expected => operation.current() && sameRuntimeScope(expected, operation.scope),
    });
  }

  const inventory = resource(() => {
    if (!active()) return null;
    const expected = scope(), connection = app.connection(), source = nativeAppearance.current()?.sourceHost;
    if (!expected || !connection || source?.hostID !== connection.id || source.url !== connection.url || source.generation !== epoch()) return null;
    return JSON.stringify([expected.hostID, expected.lease]);
  }, async (_key, { signal }) => {
    const expected = scope();
    if (!expected || !active() || signal.aborted) return;
    try {
      return { scope: expected, count: await createOwner(expected).listEnabledPlugins(signal) };
    } catch {
      // An unconfirmed inventory cannot advertise the entry for this Host.
    }
  });

  return {
    createOwner,
    enabledPluginCount(expected) {
      const latest = inventory();
      return latest && sameRuntimeScope(latest.scope, expected) ? latest.count : undefined;
    },
  };
}
