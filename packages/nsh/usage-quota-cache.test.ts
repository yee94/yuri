import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';

const testNsh = vi.hoisted(() => ({ rt: null as ReturnType<typeof createTestNshRuntime> | null }));

vi.mock('nsh', () => ({
  signal: (...args: unknown[]) => ((testNsh.rt ??= createTestNshRuntime()).signal as (...a: unknown[]) => unknown)(...args),
  computed: (...args: unknown[]) => ((testNsh.rt ??= createTestNshRuntime()).computed as (...a: unknown[]) => unknown)(...args),
  effect: (...args: unknown[]) => ((testNsh.rt ??= createTestNshRuntime()).effect as (...a: unknown[]) => unknown)(...args),
  batch: (...args: unknown[]) => ((testNsh.rt ??= createTestNshRuntime()).batch as (...a: unknown[]) => unknown)(...args),
  untracked: (...args: unknown[]) => ((testNsh.rt ??= createTestNshRuntime()).untracked as (...a: unknown[]) => unknown)(...args),
  cleanup: (...args: unknown[]) => ((testNsh.rt ??= createTestNshRuntime()).cleanup as (...a: unknown[]) => unknown)(...args),
  lifecycle: () => (testNsh.rt ??= createTestNshRuntime()).lifecycle(),
  host: { on: (...args: unknown[]) => ((testNsh.rt ??= createTestNshRuntime()).host.on as (...a: unknown[]) => unknown)(...args) },
  Storage: {
    getItem: (key: string) => (testNsh.rt ??= createTestNshRuntime()).Storage.getItem(key),
    setItem: (key: string, value: string) => (testNsh.rt ??= createTestNshRuntime()).Storage.setItem(key, value),
    removeItem: (key: string) => (testNsh.rt ??= createTestNshRuntime()).Storage.removeItem(key),
  },
}));
vi.mock('./state', () => ({ app: { connection: () => null, runtimeScope: () => null }, epoch: () => 0, captureHostOperation: () => ({ scope: null, generation: 0, current: () => false, request: async () => ({}) }) }));
vi.mock('./confirm-dialog', () => ({ showNativeConfirm: async () => ({ action: 'cancel' }) }));
vi.mock('./runtime', () => ({ observeRemoteEvents: () => () => {} }));

import type { ProviderResult } from '../ui/src/types/quota';
import { createHeaderQuotas, type HeaderQuotaSnapshot } from './chat-header-quota';
import { createSettingsUsage } from './settings-usage-core';
import {
  createHostUsageQuotaCache,
  QUOTA_SWR_STALE_MS,
  retireUsageInsightsAuthorization,
  usageHostCacheKey,
  usageHostCacheKeyFromLane,
  usageRemoteHostCacheKey,
} from './usage-insights-cache';
import { createUsageInsightsController } from './usage-insights-core';

function makeAgyProvider(opts: { staleA?: boolean; usedA?: number; staleB?: boolean; usedB?: number; fetchedAt?: number } = {}): ProviderResult {
  const usedA = opts.usedA ?? 42;
  const usedB = opts.usedB ?? 12;
  const staleA = opts.staleA ?? true;
  const staleB = opts.staleB ?? true;
  const fetchedAt = opts.fetchedAt ?? 10_000;
  return {
    providerId: 'magpie:gw:agy-tui',
    providerName: 'Antigravity (agy TUI) · Magpie',
    configured: true,
    ok: true,
    fetchedAt,
    source: 'magpie',
    sourceId: 'gw',
    sourceName: 'Magpie',
    upstreamProviderId: 'agy-tui',
    usage: {
      windows: {
        '0:5h': {
          label: 'Gemini · 5 hours',
          usedPercent: usedA,
          remainingPercent: 100 - usedA,
          windowSeconds: 18000,
          resetAfterSeconds: 3600,
          resetAt: fetchedAt + 3_600_000,
          resetAtFormatted: null,
          resetAfterFormatted: '1h',
          accountIndex: 0,
          accountName: 'API key ...7094',
        },
        '1:5h': {
          label: 'Gemini · 5 hours',
          usedPercent: usedB,
          remainingPercent: 100 - usedB,
          windowSeconds: 18000,
          resetAfterSeconds: 3600,
          resetAt: fetchedAt + 3_600_000,
          resetAtFormatted: null,
          resetAfterFormatted: '1h',
          accountIndex: 1,
          accountName: 'API key ...805c',
        },
      },
      accounts: [
        {
          id: 'gw:agy-tui:0',
          name: 'API key ...7094',
          user: 'key-7094',
          stale: staleA,
          manualRefresh: true,
          windows: {
            '0:5h': {
              label: 'Gemini · 5 hours',
              usedPercent: usedA,
              remainingPercent: 100 - usedA,
              windowSeconds: 18000,
              resetAfterSeconds: 3600,
              resetAt: fetchedAt + 3_600_000,
              resetAtFormatted: null,
              resetAfterFormatted: '1h',
              accountIndex: 0,
              accountName: 'API key ...7094',
            },
          },
        },
        {
          id: 'gw:agy-tui:1',
          name: 'API key ...805c',
          user: 'key-805c',
          stale: staleB,
          manualRefresh: true,
          windows: {
            '1:5h': {
              label: 'Gemini · 5 hours',
              usedPercent: usedB,
              remainingPercent: 100 - usedB,
              windowSeconds: 18000,
              resetAfterSeconds: 3600,
              resetAt: fetchedAt + 3_600_000,
              resetAtFormatted: null,
              resetAfterFormatted: '1h',
              accountIndex: 1,
              accountName: 'API key ...805c',
            },
          },
        },
      ],
    },
  };
}

function makeClaudeProvider(usedPercent = 25, fetchedAt = 10_000): ProviderResult {
  return {
    providerId: 'claude',
    providerName: 'Claude',
    configured: true,
    ok: true,
    fetchedAt,
    usage: {
      windows: {
        '5h': {
          label: '5 hours',
          usedPercent,
          remainingPercent: 100 - usedPercent,
          windowSeconds: 18000,
          resetAfterSeconds: 3600,
          resetAt: fetchedAt + 3_600_000,
          resetAtFormatted: null,
          resetAfterFormatted: '1h',
        },
      },
    },
  };
}

describe('NSH shared Host quota SWR cache across Desktop popover, Usage panel, Chat info sheet, and Settings', () => {
  beforeEach(() => {
    testNsh.rt = createTestNshRuntime();
  });

  it('normalizes Host cache keys identically across Desktop Services popover, Usage views, Settings, UsageDockBar, and isolates remote projects', () => {
    const conn = { id: 'host-a', url: 'http://127.0.0.1:3456', authorizationID: 'auth-1' };
    const laneKey = JSON.stringify([conn, null]);
    expect(usageHostCacheKey(conn)).toBe(usageHostCacheKeyFromLane(laneKey));

    const remote = { hubId: 'hub-1', hostId: 'remote-node', instanceId: 'inst-9', scopeGeneration: 2 };
    const remoteLaneKey = JSON.stringify([conn, remote]);
    const remoteKey = usageRemoteHostCacheKey(conn, remote);
    expect(remoteKey).toBe(usageHostCacheKeyFromLane(remoteLaneKey));
    expect(remoteKey).not.toBe(usageHostCacheKey(conn));

    const connWithoutAuth = { id: 'host-a', url: 'http://127.0.0.1:3456' };
    expect(usageHostCacheKey(connWithoutAuth)).toBe(
      usageHostCacheKeyFromLane(JSON.stringify([{ id: 'host-a', url: 'http://127.0.0.1:3456', authorizationID: null }, null])),
    );
  });

  it('shares one live SWR store between Usage panel (big panel) and Services popover / Chat info sheet', async () => {
    let now = 50_000;
    const hostKey = usageHostCacheKey({ id: 'desktop-host', url: 'http://127.0.0.1:3456', authorizationID: 'auth-shared-1' })!;
    const cache = createHostUsageQuotaCache(hostKey)!;
    const settingsPayload = {
      usageDisplayMode: 'usage',
      timeFormatPreference: '24h',
      usageDropdownProviders: ['claude'],
      usageProviderOrder: ['claude', 'magpie:gw:agy-tui'],
      magpieHiddenProviders: [],
      usageSelectedModels: {},
    };
    const agyStale = makeAgyProvider({ staleA: true, usedA: 42, staleB: true, usedB: 0, fetchedAt: now });
    const claude = makeClaudeProvider(30, now);

    const panelSend = vi.fn(async (reqPath: string, method = 'GET') => {
      if (reqPath === '/api/config/settings') return settingsPayload;
      if (reqPath === '/api/quota/claude') return claude;
      if (reqPath.startsWith('/api/quota/magpie/refresh') && method === 'POST') {
        const refreshedA = makeAgyProvider({ staleA: false, usedA: 58, staleB: true, usedB: 0, fetchedAt: now });
        return {
          sourceId: 'gw',
          provider: 'agy-tui',
          result: {
            ...refreshedA,
            usage: {
              windows: { '0:5h': refreshedA.usage!.windows['0:5h'] },
              accounts: [refreshedA.usage!.accounts![0]],
            },
          },
        };
      }
      if (reqPath.startsWith('/api/quota/magpie')) return { sources: [{ id: 'gw', identified: true, results: [agyStale] }] };
      if (reqPath.startsWith('/api/quota/')) return { providerId: reqPath.split('/').pop(), providerName: 'Other', configured: false, ok: true, fetchedAt: now, usage: null };
      if (reqPath.startsWith('/api/usage/analytics')) throw new Error('unused');
      throw new Error(`Unexpected panel route: ${reqPath}`);
    });

    const panel = createUsageInsightsController({
      send: panelSend,
      current: () => true,
      directory: '/workspace/a',
      identityKey: hostKey,
      now: () => now,
      cache: {
        readAnalytics: () => null,
        writeAnalytics: () => {},
        readQuota: () => cache.read(),
        writeQuota: (q) => { cache.write(q); },
        quota: cache,
      },
    });
    panel.setActive(true);
    await panel.refreshQuota();

    // Opening Services Popover within 10s paints immediately from shared store and skips duplicate network fetches.
    now += 2_000;
    const popoverRead = vi.fn(async (reqPath: string) => {
      throw new Error(`Should not fetch while shared SWR is fresh: ${reqPath}`);
    });
    const popoverWrite = vi.fn(async (reqPath: string, _method: string, body?: unknown) => {
      if (reqPath.startsWith('/api/quota/magpie/refresh')) {
        expect(body).toEqual({ sourceId: 'gw', provider: 'agy-tui', user: 'key-805c' });
        const freshB = makeAgyProvider({ staleA: false, usedA: 58, staleB: false, usedB: 19, fetchedAt: now });
        return {
          sourceId: 'gw',
          provider: 'agy-tui',
          result: {
            ...freshB,
            usage: {
              windows: { '1:5h': freshB.usage!.windows['1:5h'] },
              accounts: [freshB.usage!.accounts![1]],
            },
          },
        };
      }
      throw new Error(`Unexpected popover write: ${reqPath}`);
    });

    let popoverSnap: HeaderQuotaSnapshot | undefined;
    const popover = createHeaderQuotas({
      directory: '/workspace/b',
      cache,
      read: popoverRead,
      write: popoverWrite,
      current: () => true,
      now: () => now,
      changed: (snap) => { popoverSnap = snap; },
    });

    expect(popoverSnap?.loaded).toBe(true);
    expect(popoverSnap?.updatedAt).toBe(50_000);
    expect(popoverSnap?.groups.map((g) => g.id)).toEqual(['claude', 'magpie:gw:agy-tui']);
    expect(popoverSnap?.groups[1].rows[0].stale).toBe(true);
    expect(popoverSnap?.groups[1].rows[0].window.usedPercent).toBe(42);

    await popover.refresh(false);
    expect(popoverRead).not.toHaveBeenCalled();

    // Refreshing account #0 in the big Usage panel immediately broadcasts to Services Popover (clearing stale).
    now += 1_000;
    const okPanel = await panel.refreshMagpieItem({ sourceId: 'gw', provider: 'agy-tui', user: 'key-7094' });
    expect(okPanel).toBe(true);
    expect(popoverSnap?.updatedAt).toBe(now);
    expect(popoverSnap?.groups[1].rows[0].stale).toBe(false);
    expect(popoverSnap?.groups[1].rows[0].window.usedPercent).toBe(58);
    expect(popoverSnap?.groups[1].rows[1].stale).toBe(true);

    // Refreshing account #1 in Services Popover immediately broadcasts back to the big Usage panel.
    now += 1_000;
    const refreshKeyB = popoverSnap?.groups[1].rows[1].refreshKey;
    expect(refreshKeyB).toBe('magpie:gw:agy-tui#1');
    const okPopover = await popover.refreshMagpieItem(refreshKeyB!);
    expect(okPopover).toBe(true);
    expect(popoverWrite).toHaveBeenCalledTimes(1);

    const panelAgy = panel.state().usage.results.find((r) => r.providerId === 'magpie:gw:agy-tui');
    expect(panelAgy?.usage?.accounts?.[0].stale).toBe(false);
    expect(panelAgy?.usage?.accounts?.[0].windows['0:5h'].usedPercent).toBe(58);
    expect(panelAgy?.usage?.accounts?.[1].stale).toBe(false);
    expect(panelAgy?.usage?.accounts?.[1].windows['1:5h'].usedPercent).toBe(19);

    popover.dispose();
    panel.dispose();
  });

  it('preserves rawMagpie targets across repeated full refreshes and skips big panel re-fetch when popover covered all configured providers', async () => {
    let now = 80_000;
    const hostKey = usageHostCacheKey({ id: 'host-repeat', url: 'http://127.0.0.1:3456', authorizationID: 'auth-repeat' })!;
    const cache = createHostUsageQuotaCache(hostKey)!;

    let refreshCount = 0;
    const read = vi.fn(async (reqPath: string) => {
      if (reqPath === '/api/config/settings') {
        return { usageDisplayMode: 'remaining', timeFormatPreference: '24h', usageDropdownProviders: ['claude'], magpieHiddenProviders: [] };
      }
      if (reqPath === '/api/quota/providers') return { providers: ['claude'] };
      if (reqPath === '/api/quota/claude') return makeClaudeProvider(20, now);
      if (reqPath.startsWith('/api/quota/magpie')) {
        refreshCount++;
        return { sources: [{ id: 'gw', identified: true, results: [makeAgyProvider({ staleA: true, usedA: 30 + refreshCount, fetchedAt: now })] }] };
      }
      throw new Error(`Unexpected read: ${reqPath}`);
    });
    const write = vi.fn(async () => {
      const fresh = makeAgyProvider({ staleA: false, usedA: 44, fetchedAt: now });
      return {
        sourceId: 'gw',
        provider: 'agy-tui',
        result: { ...fresh, usage: { windows: { '0:5h': fresh.usage!.windows['0:5h'] }, accounts: [fresh.usage!.accounts![0]] } },
      };
    });

    let snap: HeaderQuotaSnapshot | undefined;
    const popover = createHeaderQuotas({
      directory: '/workspace/a',
      cache,
      read,
      write,
      current: () => true,
      now: () => now,
      changed: (next) => { snap = next; },
    });

    // Two consecutive forced refreshes must NOT wipe rawMagpie entries before single-account refresh.
    await popover.refresh(true);
    now += 1_000;
    await popover.refresh(true);
    expect(refreshCount).toBe(2);

    const keyA = snap?.groups.find((g) => g.id === 'magpie:gw:agy-tui')?.rows[0].refreshKey;
    expect(keyA).toBe('magpie:gw:agy-tui#0');
    const refreshed = await popover.refreshMagpieItem(keyA!);
    expect(refreshed).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);

    // Because popover covered all configured providers ('claude'), opening SettingsUsage within 10s skips re-fetch.
    now += 2_000;
    const settingsSend = vi.fn(async () => { throw new Error('Should not refetch while shared full SWR is fresh'); });
    const settingsOwner = createSettingsUsage({
      send: settingsSend,
      current: () => true,
      quotaCache: cache,
      now: () => now,
    });
    settingsOwner.setActive(true);
    await Promise.resolve();
    expect(settingsSend).not.toHaveBeenCalled();
    expect(settingsOwner.state().results.find((r) => r.providerId === 'magpie:gw:agy-tui')?.usage?.accounts?.[0].stale).toBe(false);

    // After 10s TTL expires, reopening revalidates in background while keeping cached data painted.
    now += QUOTA_SWR_STALE_MS + 1;
    expect(cache.isFresh('all', QUOTA_SWR_STALE_MS, now)).toBe(false);

    settingsOwner.dispose();
    popover.dispose();
  });

  it('hydrates disk snapshots for first paint without marking SWR fresh, and purges memory + Storage on authorization retirement', async () => {
    vi.useFakeTimers();
    try {
      const hostKey = usageHostCacheKey({ id: 'host-retire', url: 'http://127.0.0.1:3456', authorizationID: 'auth-old' })!;
      const otherKey = usageHostCacheKey({ id: 'host-retire', url: 'http://127.0.0.1:3456', authorizationID: 'auth-keep' })!;
      const oldCache = createHostUsageQuotaCache(hostKey)!;
      const keepCache = createHostUsageQuotaCache(otherKey)!;

      oldCache.write({ results: [makeClaudeProvider(40, 1000)], preferences: { usageDisplayMode: 'usage' }, updatedAt: 1000 }, { fresh: true, now: 1000 });
      keepCache.write({ results: [makeClaudeProvider(10, 1000)], preferences: { usageDisplayMode: 'remaining' }, updatedAt: 1000 }, { fresh: true, now: 1000 });

      // Flush debounced disk writes.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(oldCache.read()?.results).toHaveLength(1);
      expect(oldCache.isFresh('all', QUOTA_SWR_STALE_MS, 2000)).toBe(true);

      // Retire only auth-old: clears memory + Storage for auth-old, leaves auth-keep untouched.
      await retireUsageInsightsAuthorization('host-retire', 'auth-old');
      expect(oldCache.read()).toBeNull();
      expect(oldCache.isFresh('header', QUOTA_SWR_STALE_MS, 2000)).toBe(false);
      await oldCache.load();
      expect(oldCache.read()).toBeNull();

      expect(keepCache.read()?.results[0].providerId).toBe('claude');
      expect(keepCache.isFresh('all', QUOTA_SWR_STALE_MS, 2000)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
