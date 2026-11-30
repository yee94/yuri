import type { UsageWindow } from '@/types/quota';

type AccountRef = { name: string; user?: string; kind?: string; windows?: Record<string, unknown> };

/**
 * Tag each window with its owning account, derived from the `<account> · <window>` key
 * convention the host uses, so it works against any host version. Returns the same entries
 * when the provider has fewer than two accounts.
 */
export const tagWindowsWithAccount = (
  entries: Array<[string, UsageWindow]>,
  accounts: ReadonlyArray<AccountRef> | undefined,
): Array<[string, UsageWindow]> => {
  if (!accounts || accounts.length < 2) return entries;
  const names = accounts.map((account) => account.name).filter(Boolean).sort((a, b) => b.length - a.length);
  const seenNames = new Set<string>();
  const repeatedNames = new Set<string>();
  for (const name of names) {
    if (seenNames.has(name)) repeatedNames.add(name);
    seenNames.add(name);
  }
  const owners = new Map<string, { accountIndex: number; accountName: string }>();
  const visibleKeys = new Set(entries.map(([key]) => key));
  // Recover the Host's flattened keys from its account windows, including the collision suffix.
  accounts.forEach((account, index) => {
    if (!repeatedNames.has(account.name)) return;
    const owner = { accountIndex: index, accountName: account.user || account.name };
    for (const key of Object.keys(account.windows ?? {})) {
      if (key === 'balance') {
        const balanceKey = `${account.name} · ${account.kind ?? ''} (${index + 1})`;
        if (visibleKeys.has(balanceKey)) owners.set(balanceKey, owner);
        continue;
      }
      const match = /^(\d+):(.*)$/s.exec(key);
      if (!match) continue;
      const base = `${account.name} · ${match[2]}`;
      const flatKey = owners.has(base) ? `${base} (${index + 1}.${Number(match[1]) + 1})` : base;
      if (visibleKeys.has(flatKey)) owners.set(flatKey, owner);
    }
  });
  return entries.map(([key, window]) => {
    const owner = owners.get(key);
    if (owner) return [key, { ...window, ...owner }];
    const name = names.find((candidate) => key.startsWith(`${candidate} · `));
    return name ? [key, { ...window, accountName: name }] : [key, window];
  });
};

/**
 * Account label to show above `windows[index]`, or null. Labels only appear when the
 * windows span more than one account, so single-account providers render unchanged.
 */
export const accountHeadingForWindows = (windows: ReadonlyArray<UsageWindow>, index: number): string | null => {
  const identity = (window: UsageWindow | undefined) => window?.accountIndex ?? (window?.accountName || undefined);
  const current = windows[index];
  const key = identity(current);
  if (!current?.accountName || identity(windows[index - 1]) === key) return null;
  return windows.some((window) => identity(window) !== undefined && identity(window) !== key) ? current.accountName : null;
};

export const accountHeadingAt = (entries: ReadonlyArray<[string, UsageWindow]>, index: number): string | null =>
  accountHeadingForWindows(entries.map(([, window]) => window), index);
