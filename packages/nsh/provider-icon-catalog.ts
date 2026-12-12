import { signal } from 'nsh';
import { colorScheme } from './appearance-colors';
import type { GuiProviderIcon } from './gui-plugin-preview';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

const catalog = signal<{
  scope: RuntimeScope;
  current: () => RuntimeScope | null;
  icons: Map<string, GuiProviderIcon>;
} | null>(null);

export function setProviderIcons(scope: RuntimeScope, current: () => RuntimeScope | null, rows?: readonly GuiProviderIcon[]) {
  if (!sameRuntimeScope(scope, current())) return;
  catalog.set(rows?.length ? { scope, current, icons: new Map(rows.map(row => [row.providerID, row])) } : null);
}

export function customProviderIcon(id: string) {
  const value = catalog();
  if (!value || !sameRuntimeScope(value.scope, value.current())) return;
  const icon = value.icons.get(id);
  return icon && (colorScheme() === 'dark' ? icon.dark : icon.light);
}
