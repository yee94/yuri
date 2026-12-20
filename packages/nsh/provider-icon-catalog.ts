import { signal } from 'nsh';
import { colorScheme } from './appearance-colors';
import type { GuiProviderIcon } from './gui-plugin-preview';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

type ProviderIconCatalogEntry = {
  scope: RuntimeScope;
  icons: ReadonlyMap<string, GuiProviderIcon>;
};

const catalogs = signal<ReadonlyMap<string, ProviderIconCatalogEntry>>(new Map());

function scopeKey(scope: RuntimeScope): string {
  return JSON.stringify([scope.hostID, scope.lease]);
}

export function setProviderIcons(scope: RuntimeScope, current: () => RuntimeScope | null, rows?: readonly GuiProviderIcon[]) {
  if (!sameRuntimeScope(scope, current())) return;
  const key = scopeKey(scope);
  const prev = catalogs();
  const next = new Map(prev);
  if (rows?.length) {
    next.set(key, { scope, icons: new Map(rows.map(row => [row.providerID, row])) });
  } else {
    next.delete(key);
  }
  if (next.size === prev.size && [...next].every(([entryKey, entry]) => prev.get(entryKey) === entry)) return;
  catalogs.set(next);
}

export function customProviderIcon(id: string, current: () => RuntimeScope | null) {
  const scope = current();
  if (!scope) return;
  const entry = catalogs().get(scopeKey(scope));
  if (!entry || !sameRuntimeScope(entry.scope, scope)) return;
  const icon = entry.icons.get(id);
  return icon && (colorScheme() === 'dark' ? icon.dark : icon.light);
}
