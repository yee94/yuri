import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';

const testNsh = vi.hoisted(() => ({ rt: null as ReturnType<typeof createTestNshRuntime> | null }));
const getRt = () => (testNsh.rt ??= createTestNshRuntime());

vi.mock('nsh', () => ({
  signal: (...args: unknown[]) => (getRt().signal as (...a: unknown[]) => unknown)(...args),
  computed: (...args: unknown[]) => (getRt().computed as (...a: unknown[]) => unknown)(...args),
  effect: (...args: unknown[]) => (getRt().effect as (...a: unknown[]) => unknown)(...args),
  batch: (...args: unknown[]) => (getRt().batch as (...a: unknown[]) => unknown)(...args),
  untracked: (...args: unknown[]) => (getRt().untracked as (...a: unknown[]) => unknown)(...args),
  cleanup: (...args: unknown[]) => (getRt().cleanup as (...a: unknown[]) => unknown)(...args),
  lifecycle: () => getRt().lifecycle(),
  host: { on: (...args: unknown[]) => (getRt().host.on as (...a: unknown[]) => unknown)(...args) },
  Storage: {
    getItem: (key: string) => getRt().Storage.getItem(key),
    setItem: (key: string, value: string) => getRt().Storage.setItem(key, value),
    removeItem: (key: string) => getRt().Storage.removeItem(key),
  },
}));
vi.mock('./state', () => ({
  app: { connection: () => null, runtimeScope: () => null },
  epoch: () => 0,
  captureHostOperation: () => ({ scope: null, generation: 0, current: () => false, request: async () => ({}) }),
}));
vi.mock('./confirm-dialog', () => ({ showNativeConfirm: async () => ({ action: 'cancel' }) }));
vi.mock('./runtime', () => ({ observeRemoteEvents: () => () => {} }));

import type { ProviderResult } from '../ui/src/types/quota';
import { createHeaderQuotas, type HeaderQuotaSnapshot } from './chat-header-quota';
import { createSettingsUsage } from './settings-usage-core';
import { usageResult, usageWindow } from './settings-usage-fixture-data';
import {
  createHostUsageQuotaCache,
  isCachedUsageQuotaFresh,
  loadUsageInsightsCache,
  readCachedUsageQuota,
  retireUsageInsightsAuthorization,
  usageHostCacheKey,
  usageHostCacheKeyFromLane,
  writeCachedUsageQuota,
} from './usage-insights-cache';
import { createUsageInsightsController } from './usage-insights-core';

const connA = { id: 'conn-a', url: 'https://host-a.example', authorizationID: 'auth-1' };
const connB = { id: 'conn-b', url: 'https://host-b.example', authorizationID: 'auth-2' };
const remoteTarget = { hubId: 'hub-1', hostId: 'remote-1', instanceId: 'inst-1' };

function magpieAgy(aliceUsed: number, bobUsed = 30, stale = false): ProviderResult {
  const aliceWin = usageWindow({ label: '5h', usedPercent: aliceUsed, remainingPercent: 100 - aliceUsed, resetAt: 9_999_999_999_999 });
  const bobWin = usageWindow({ label: '5h', usedPercent: bobUsed, remainingPercent: 100 - bobUsed, resetAt: 9_999_999_999_999 });
  return usageResult({
    providerId: 'magpie:gw:agy-tui',
    providerName: 'Antigravity · Magpie',
    source: 'magpie',
    sourceId: 'gw',
    upstreamProviderId: 'agy-tui',
    fetchedAt: 1000,
    usage: {
      windows: { 'Alice · 5h': aliceWin, 'Bob · 5h': bobWin },
      accounts: [
        { id: 'acc-alice', name: 'Alice', user: 'alice@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 1000, stale, manualRefresh: true, windows: { '0:5h': aliceWin } },
        { id: 'acc-bob', name: 'Bob', user: 'bob@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 1000, stale: false, windows: { '0:5h': bobWin } },
      ],
    },
  });
}

describe('NSH shared quota cache across Usage tab, Settings, and Chat header ring', () => {
  beforeEach(async () => {
    await retireUsageInsightsAuthorization(connA.id, connA.authorizationID);
    await retireUsageInsightsAuthorization(connB.id, connB.authorizationID);
  });

  it('produces identical canonical keys across connection, lane identity, and isolates remote targets', () => {
    const direct = usageHostCacheKey(connA);
    const fromLane = usageHostCacheKeyFromLane(JSON.stringify([connA, null]));
    const remoteDirect = usageHostCacheKey(connA, remoteTarget);
    const remoteLane = usageHostCacheKeyFromLane(JSON.stringify([connA, remoteTarget]));

    expect(direct).toBe(JSON.stringify(['conn-a', 'https://host-a.example', 'auth-1']));
    expect(fromLane).toBe(direct);
    expect(remoteDirect).toBe(remoteLane);
    expect(remoteDirect).not.toBe(direct);
  });

  it('shares confirmed Usage tab quota directly with Chat header ring without redundant reads inside SWR window', async () => {
    const hostKey = usageHostCacheKey(connA)!;
    const sharedQuota = createHostUsageQuotaCache(hostKey)!;
    const codex = usageResult({
      providerId: 'codex',
      providerName: 'Codex',
      usage: { windows: { '5h': usageWindow({ usedPercent: 25, remainingPercent: 75 }) } },
    });
    const agy = magpieAgy(40);
    const tabSend = vi.fn(async (reqPath: string) => {
      if (reqPath.startsWith('/api/usage/analytics')) throw new Error('skip analytics');
      if (reqPath === '/api/config/settings') return { usageDisplayMode: 'remaining', timeFormatPreference: '24h', usageDropdownProviders: ['codex'] };
      if (reqPath === '/api/quota/codex') return codex;
      if (reqPath.startsWith('/api/quota/magpie')) return { sources: [{ id: 'gw', identified: true, results: [agy] }] };
      return usageResult({ providerId: reqPath.split('/').at(-1) as ProviderResult['providerId'], configured: false, usage: null });
    });

    const tab = createUsageInsightsController({
      send: tabSend,
      current: () => true,
      identityKey: hostKey,
      cache: {
        readAnalytics: () => null,
        writeAnalytics: () => {},
        readQuota: () => sharedQuota.read(),
        writeQuota: (q) => sharedQuota.write(q),
        sharedQuota,
      },
    });
    tab.setActive(true);
    await tab.refreshQuota();
    expect(isCachedUsageQuotaFresh(hostKey)).toBe(true);

    let headerSnapshot: HeaderQuotaSnapshot | undefined;
    const headerRead = vi.fn(async () => {
      throw new Error('Header ring should reuse fresh shared cache without refetching');
    });
    const header = createHeaderQuotas({
      directory: '/workspace/proj-1',
      read: headerRead,
      current: () => true,
      changed: (next) => { headerSnapshot = next; },
      cache: sharedQuota,
    });

    // Immediate first-frame paint from shared cache before refresh is even called.
    expect(headerSnapshot?.loaded).toBe(true);
    expect(headerSnapshot?.displayMode).toBe('remaining');
    expect(headerSnapshot?.timeFormat).toBe('24h');
    expect(headerSnapshot?.groups.map((g) => g.id)).toEqual(['codex', 'magpie:gw:agy-tui']);

    // Opening the ring inside the 10s SWR freshness window performs 0 network requests.
    await header.refresh();
    expect(headerRead).not.toHaveBeenCalled();

    header.dispose();
    tab.dispose();
  });

  it('syncs Chat header ring refresh and single-account Magpie refresh back into Usage tab and sibling chats', async () => {
    const hostKey = usageHostCacheKey(connA)!;
    const sharedQuota = createHostUsageQuotaCache(hostKey)!;
    const codex = usageResult({
      providerId: 'codex',
      providerName: 'Codex',
      usage: { windows: { '5h': usageWindow({ usedPercent: 20, remainingPercent: 80 }) } },
    });
    const claude = usageResult({
      providerId: 'claude',
      providerName: 'Claude',
      usage: { windows: { '5h': usageWindow({ usedPercent: 50, remainingPercent: 50 }) } },
    });

    // Seed an existing provider not included in header dropdown to verify partial merge preserves it.
    sharedQuota.write(
      { results: [claude, codex, magpieAgy(60, 30, true)], preferences: { usageDropdownProviders: ['codex'], usageDisplayMode: 'usage' } },
      { confirmed: false },
    );

    const tabSend = vi.fn(async () => { throw new Error('tab should not refetch while fresh'); });
    const tab = createUsageInsightsController({
      send: tabSend,
      current: () => true,
      identityKey: hostKey,
      cache: {
        readAnalytics: () => null,
        writeAnalytics: () => {},
        readQuota: () => sharedQuota.read(),
        writeQuota: (q) => sharedQuota.write(q),
        sharedQuota,
      },
    });

    let chatASnap: HeaderQuotaSnapshot | undefined;
    let chatBSnap: HeaderQuotaSnapshot | undefined;
    const chatARead = vi.fn(async (reqPath: string) => {
      if (reqPath === '/api/config/settings') return { usageDropdownProviders: ['codex'], usageDisplayMode: 'remaining' };
      if (reqPath === '/api/quota/providers') return { providers: ['claude', 'codex'] };
      if (reqPath === '/api/quota/codex') return usageResult({ providerId: 'codex', providerName: 'Codex', usage: { windows: { '5h': usageWindow({ usedPercent: 33, remainingPercent: 67 }) } } });
      if (reqPath.startsWith('/api/quota/magpie')) return { sources: [{ id: 'gw', name: 'GW', results: [magpieAgy(60, 30, true)] }] };
      throw new Error(`Unexpected path ${reqPath}`);
    });
    const chatAWrite = vi.fn(async () => ({
      sourceId: 'gw',
      provider: 'agy-tui',
      user: 'alice@example.com',
      result: {
        ...magpieAgy(12, 30, false),
        fetchedAt: 2000,
        usage: {
          windows: { 'Alice · 5h': usageWindow({ label: '5h', usedPercent: 12, remainingPercent: 88, resetAt: 9_999_999_999_999 }) },
          accounts: [
            { id: 'acc-alice', name: 'Alice', user: 'alice@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 2000, stale: false, manualRefresh: true, windows: { '0:5h': usageWindow({ label: '5h', usedPercent: 12, remainingPercent: 88, resetAt: 9_999_999_999_999 }) } },
          ],
        },
      },
    }));

    const chatA = createHeaderQuotas({ directory: '/workspace/a', read: chatARead, write: chatAWrite, current: () => true, changed: (s) => { chatASnap = s; }, cache: sharedQuota });
    const chatBRead = vi.fn(async () => { throw new Error('Chat B should hit shared cache'); });
    const chatB = createHeaderQuotas({ directory: '/workspace/b', read: chatBRead, current: () => true, changed: (s) => { chatBSnap = s; }, cache: sharedQuota });

    await chatA.refresh();
    // Partial merge kept claude in the shared store because /api/quota/providers still reports it configured.
    expect(readCachedUsageQuota(hostKey)?.results.map((r) => r.providerId)).toEqual(expect.arrayContaining(['claude', 'codex', 'magpie:gw:agy-tui']));
    // Chat B and background Usage tab received the updated codex reading immediately.
    expect(chatBSnap?.groups.find((g) => g.id === 'codex')?.rows[0].window.usedPercent).toBe(33);
    expect(tab.state().usage.results.find((r) => r.providerId === 'codex')?.usage?.windows['5h'].usedPercent).toBe(33);

    // Chat B opening inside SWR window makes zero network calls.
    await chatB.refresh();
    expect(chatBRead).not.toHaveBeenCalled();

    // Single-account Magpie refresh in Chat A propagates to both Chat B and the Usage tab while preserving Bob.
    expect(await chatA.refreshMagpieItem('magpie:gw:agy-tui#0')).toBe(true);
    expect(chatASnap?.groups.find((g) => g.id === 'magpie:gw:agy-tui')?.rows[0].window.usedPercent).toBe(12);
    expect(chatBSnap?.groups.find((g) => g.id === 'magpie:gw:agy-tui')?.rows.map((r) => r.window.usedPercent)).toEqual([12, 30]);
    const tabAgy = tab.state().quotaCards.find((c) => c.id === 'magpie:gw:agy-tui');
    expect(tabAgy?.rows.map((r) => r.windows[0][1].usedPercent)).toEqual([12, 30]);

    // Switching back to Usage tab inside SWR window skips full quota fetch (only analytics may attempt).
    tab.setActive(true);
    expect(tabSend.mock.calls.filter(([p]) => String(p).startsWith('/api/quota/'))).toEqual([]);

    chatA.dispose();
    chatB.dispose();
    tab.dispose();
  });

  it('propagates preference changes from SettingsUsage into the shared cache and active Chat header ring', async () => {
    const hostKey = usageHostCacheKey(connA)!;
    const sharedQuota = createHostUsageQuotaCache(hostKey)!;
    let settings: Record<string, unknown> = { usageDisplayMode: 'usage', usageDropdownProviders: ['codex'] };
    const codex = usageResult({ providerId: 'codex', providerName: 'Codex', usage: { windows: { '5h': usageWindow({ usedPercent: 45, remainingPercent: 55 }) } } });
    const send = vi.fn(async (reqPath: string, method = 'GET', body?: unknown) => {
      if (reqPath === '/api/config/settings') {
        if (method === 'PUT') { settings = { ...settings, ...(body as Record<string, unknown>) }; return { success: true }; }
        return structuredClone(settings);
      }
      if (reqPath.startsWith('/api/quota/magpie')) return { sources: [] };
      if (reqPath === '/api/quota/codex') return codex;
      return usageResult({ providerId: reqPath.split('/').at(-1) as ProviderResult['providerId'], configured: false, usage: null });
    });

    const settingsOwner = createSettingsUsage({ send, current: () => true, providers: ['codex'], cache: sharedQuota, requireFullSettings: true });
    let headerSnap: HeaderQuotaSnapshot | undefined;
    const header = createHeaderQuotas({ directory: '/workspace', read: async () => ({}), current: () => true, changed: (s) => { headerSnap = s; }, cache: sharedQuota });

    settingsOwner.setActive(true);
    await settingsOwner.refresh();
    expect(headerSnap?.displayMode).toBe('usage');

    await settingsOwner.setPreference({ usageDisplayMode: 'remaining' });
    expect(headerSnap?.displayMode).toBe('remaining');
    expect(readCachedUsageQuota(hostKey)?.preferences?.usageDisplayMode).toBe('remaining');

    header.dispose();
    settingsOwner.dispose();
  });

  it('isolates local Host cache from remote project Host cache and never treats durable hydration as fresh', async () => {
    const localKey = usageHostCacheKey(connA)!;
    const remoteKey = usageHostCacheKey(connA, remoteTarget)!;
    const localCache = createHostUsageQuotaCache(localKey)!;
    const remoteCache = createHostUsageQuotaCache(remoteKey)!;

    writeCachedUsageQuota(
      localKey,
      { results: [usageResult({ providerId: 'codex', providerName: 'Codex', usage: { windows: { '5h': usageWindow({ usedPercent: 10, remainingPercent: 90 }) } } })], preferences: {} },
      { confirmed: true },
    );
    expect(remoteCache.read()).toBeNull();
    expect(localCache.isFresh()).toBe(true);
    expect(remoteCache.isFresh()).toBe(false);

    // Persisted hydration seeds memory without marking fresh, so revalidation still runs.
    const coldKey = usageHostCacheKey(connB)!;
    writeCachedUsageQuota(
      coldKey,
      { results: [usageResult({ providerId: 'claude', providerName: 'Claude', usage: { windows: { '5h': usageWindow({ usedPercent: 55, remainingPercent: 45 }) } } })], preferences: {} },
      { confirmed: false },
    );
    expect(isCachedUsageQuotaFresh(coldKey)).toBe(false);
    await loadUsageInsightsCache(coldKey);
    expect(readCachedUsageQuota(coldKey)?.results[0].providerId).toBe('claude');
    expect(isCachedUsageQuotaFresh(coldKey)).toBe(false);

    // Revoking authorization clears both local and remote records for that connection+authorization.
    writeCachedUsageQuota(
      remoteKey,
      { results: [usageResult({ providerId: 'codex', providerName: 'Codex' })], preferences: {} },
      { confirmed: true },
    );
    await retireUsageInsightsAuthorization(connA.id, connA.authorizationID);
    expect(readCachedUsageQuota(localKey)).toBeNull();
    expect(readCachedUsageQuota(remoteKey)).toBeNull();
    expect(isCachedUsageQuotaFresh(localKey)).toBe(false);
    expect(isCachedUsageQuotaFresh(remoteKey)).toBe(false);
  });
});
