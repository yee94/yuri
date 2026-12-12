import type { ProviderResult, UsageWindow } from '../../types/quota';
import { accountHeadingForWindows } from './accountGroups';

export interface MagpieRefreshTarget {
  sourceId: string;
  provider: string;
  user?: string;
}

const ZCODE_GIFT_SIGNIN_HINT = "ZCode gift plans (-Trial models) need ZCode's sign-in";

function decodeUpstreamProviderId(providerId: string, sourceId: string): string | null {
  const prefix = `magpie:${sourceId}:`;
  if (!providerId.startsWith(prefix)) return null;
  const encoded = providerId.slice(prefix.length);
  if (!encoded) return null;
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.trim() ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the exact Magpie source/provider(/user) identity for a targeted single-item refresh.
 * Only accounts/cards explicitly flagged `manualRefresh: true` by Magpie (such as `agy-tui`,
 * `agy-cli`, deferred/when-asked accounts that skip automatic reads) expose a manual refresh
 * target. When `account` is passed, a non-empty `account.user` is also required so an empty
 * user can never silently widen an account refresh into a whole-provider refresh.
 */
export function resolveMagpieRefreshTarget(
  result: ProviderResult,
  account?: { user?: string; manualRefresh?: boolean } | null,
): MagpieRefreshTarget | null {
  if (result.source !== 'magpie' || typeof result.sourceId !== 'string' || !result.sourceId.trim()) {
    return null;
  }
  const sourceId = result.sourceId.trim();
  const provider = typeof result.upstreamProviderId === 'string' && result.upstreamProviderId.trim()
    ? result.upstreamProviderId.trim()
    : decodeUpstreamProviderId(result.providerId, sourceId);
  if (!provider) return null;
  if (account !== undefined && account !== null) {
    if (account.manualRefresh !== true) return null;
    const user = typeof account.user === 'string' ? account.user : '';
    if (!user.trim()) return null;
    return { sourceId, provider, user };
  }
  if (!result.usage?.accounts?.some((entry) => entry.manualRefresh === true)) return null;
  return { sourceId, provider, user: '' };
}

export function magpieRefreshKey(target: MagpieRefreshTarget): string {
  const user = typeof target.user === 'string' ? target.user.toLowerCase() : '';
  return `${target.sourceId}\0${target.provider}\0${user}`;
}

export function isMagpieRefreshConflict(
  activeKeys: Iterable<string>,
  target: MagpieRefreshTarget,
): boolean {
  const exact = magpieRefreshKey(target);
  const card = magpieRefreshKey({ sourceId: target.sourceId, provider: target.provider, user: '' });
  const providerPrefix = `${target.sourceId}\0${target.provider}\0`;
  const isCard = !target.user;
  for (const key of activeKeys) {
    if (key === exact || key === card) return true;
    if (isCard && key.startsWith(providerPrefix)) return true;
  }
  return false;
}

export function isMagpieTargetRefreshing(
  active: Record<string, boolean> | Iterable<string> | null | undefined,
  target: MagpieRefreshTarget | null | undefined,
): boolean {
  if (!target || !active) return false;
  const keys: Iterable<string> = Symbol.iterator in Object(active)
    ? (active as Iterable<string>)
    : Object.entries(active as Record<string, boolean>).filter(([, value]) => Boolean(value)).map(([key]) => key);
  return isMagpieRefreshConflict(keys, target);
}

export function hasMultipleAccountSections(windows: ReadonlyArray<UsageWindow>): boolean {
  for (let index = 0; index < windows.length; index++) {
    if (accountHeadingForWindows(windows, index) !== null) return true;
  }
  return false;
}

/**
 * Resolves a single-account refresh target for a `UsageRingGrid` section from its owning
 * `ProviderResult` and section windows, matching by `accountIndex` first and then unique name/user.
 */
export function resolveMagpieAccountTargetForWindows(
  result: ProviderResult | null | undefined,
  windows: ReadonlyArray<UsageWindow>,
): { target: MagpieRefreshTarget; label: string } | null {
  if (!result || result.source !== 'magpie') return null;
  const accounts = result.usage?.accounts;
  if (!accounts || accounts.length === 0) return null;

  const first = windows[0];
  let matched = typeof first?.accountIndex === 'number' && Number.isSafeInteger(first.accountIndex) && first.accountIndex >= 0
    ? accounts[first.accountIndex]
    : undefined;

  if (!matched && first?.accountName) {
    const byName = accounts.filter((account) => account.name === first.accountName);
    if (byName.length === 1) {
      matched = byName[0];
    } else {
      const byUser = accounts.filter((account) => account.user === first.accountName);
      if (byUser.length === 1) matched = byUser[0];
    }
  }

  if (!matched) return null;
  const target = resolveMagpieRefreshTarget(result, matched);
  if (!target) return null;
  return {
    target,
    label: matched.name || matched.user || target.provider,
  };
}

function rebuildFlattenedWindows(
  accounts: NonNullable<NonNullable<ProviderResult['usage']>['accounts']>,
  upstreamProviderId?: string,
): Record<string, UsageWindow> {
  const windows: Record<string, UsageWindow> = {};
  accounts.forEach((account, accountIndex) => {
    const entries = Object.entries(account.windows ?? {});
    entries.forEach(([key, window], windowIndex) => {
      if (key === 'balance') {
        windows[`${account.name} · ${account.kind} (${accountIndex + 1})`] = window;
        return;
      }
      const name = window.label ?? key;
      if (upstreamProviderId === 'zcode' && name === ZCODE_GIFT_SIGNIN_HINT) return;
      const label = `${account.name} · ${name}`;
      const targetKey = Object.prototype.hasOwnProperty.call(windows, label)
        ? `${label} (${accountIndex + 1}.${windowIndex + 1})`
        : label;
      windows[targetKey] = window;
    });
  });
  return windows;
}

export function preserveMagpieManualRefresh(previous: ProviderResult, refreshed: ProviderResult): ProviderResult {
  const usage = refreshed.usage;
  if (!usage?.accounts?.length) return refreshed;
  const manualAccounts = new Set<string>();
  for (const account of previous.usage?.accounts ?? []) {
    if (account.manualRefresh === true) manualAccounts.add(account.id);
  }
  if (!manualAccounts.size) return refreshed;
  return {
    ...refreshed,
    usage: {
      ...usage,
      accounts: usage.accounts.map(account => account.manualRefresh === undefined && manualAccounts.has(account.id)
        ? { ...account, manualRefresh: true }
        : account),
    },
  };
}

/**
 * Merges a targeted Magpie refresh result into the existing provider list while preserving
 * all unrelated providers and (for single-account refreshes) all sibling accounts untouched.
 */
export function mergeMagpieRefreshResult(
  results: ProviderResult[],
  refreshed: ProviderResult,
  target: MagpieRefreshTarget,
): ProviderResult[] {
  if (
    refreshed.source !== 'magpie'
    || refreshed.sourceId !== target.sourceId
    || !refreshed.providerId.startsWith(`magpie:${target.sourceId}:`)
  ) {
    return results;
  }
  const index = results.findIndex((item) => item.providerId === refreshed.providerId);
  if (index < 0) return [...results, refreshed];

  const existing = results[index];
  const user = typeof target.user === 'string' ? target.user : '';
  if (!user || !existing.usage?.accounts?.length || !refreshed.usage?.accounts?.length) {
    const next = results.slice();
    next[index] = preserveMagpieManualRefresh(existing, refreshed);
    return next;
  }

  const accounts = existing.usage.accounts.slice();
  const targetUserLower = user.toLowerCase();
  for (const incoming of refreshed.usage.accounts) {
    let matchIndex = accounts.findIndex((candidate) => candidate.id === incoming.id);
    if (matchIndex < 0 && incoming.user) {
      const userMatches = accounts
        .map((candidate, candidateIndex) => (candidate.user.toLowerCase() === incoming.user.toLowerCase() ? candidateIndex : -1))
        .filter((candidateIndex) => candidateIndex >= 0);
      if (userMatches.length === 1) matchIndex = userMatches[0];
    }
    if (matchIndex < 0) {
      const targetMatches = accounts
        .map((candidate, candidateIndex) => (candidate.user.toLowerCase() === targetUserLower ? candidateIndex : -1))
        .filter((candidateIndex) => candidateIndex >= 0);
      if (targetMatches.length === 1) matchIndex = targetMatches[0];
    }
    const previous = matchIndex >= 0 ? accounts[matchIndex] : undefined;
    const nextAccount = previous?.manualRefresh === true && incoming.manualRefresh === undefined
      ? { ...incoming, manualRefresh: true }
      : incoming;
    if (matchIndex >= 0) accounts[matchIndex] = nextAccount;
    else accounts.push(nextAccount);
  }

  const upstreamProviderId = refreshed.upstreamProviderId ?? existing.upstreamProviderId ?? target.provider;
  const hasAccountError = accounts.some((account) => Boolean(account.error));
  const merged: ProviderResult = {
    ...existing,
    providerName: refreshed.providerName || existing.providerName,
    upstreamProviderId,
    configured: refreshed.configured,
    ok: !hasAccountError,
    error: hasAccountError ? 'Some Magpie accounts could not be refreshed' : undefined,
    fetchedAt: Math.max(existing.fetchedAt || 0, refreshed.fetchedAt || 0),
    usage: {
      ...existing.usage,
      accounts,
      windows: rebuildFlattenedWindows(accounts, upstreamProviderId),
    },
  };

  const next = results.slice();
  next[index] = merged;
  return next;
}
