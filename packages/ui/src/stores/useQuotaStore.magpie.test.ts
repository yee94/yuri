import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/queryRuntime';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { resetQuotaStoreForRuntimeSwitch, selectHasUnreadLowQuota, useQuotaStore } from './useQuotaStore';
import type { ProviderResult } from '@/types';

const directory = vi.hoisted(() => ({ currentDirectory: '/project-a' }));
vi.mock('@/stores/useDirectoryStore', () => ({ useDirectoryStore: Object.assign(() => directory.currentDirectory, { getState: () => directory }) }));
const quota = (sourceId: string, provider = 'claude'): ProviderResult => ({
  providerId: `magpie:${sourceId}:${provider}`, providerName: provider, source: 'magpie', sourceId,
  ok: true, configured: true, fetchedAt: 1, usage: { windows: {} },
});
const source = (id: string, results = [quota(id)]) => ({ id, name: id, results });
const respond = (sources: ReturnType<typeof source>[]) => vi.stubGlobal('fetch', vi.fn(async () => Response.json({ sources })));

beforeEach(() => {
  resetQuotaStoreForRuntimeSwitch(); queryClient.clear();
  switchRuntimeEndpoint({ apiBaseUrl: 'https://quota.test' });
  directory.currentDirectory = '/project-a';
  useQuotaStore.setState({ magpieUsageUrl: '', magpieHiddenProviders: [], dropdownProviderIds: ['claude'] });
});
afterEach(() => vi.unstubAllGlobals());

describe('dynamic Magpie quota lifecycle', () => {
  it('keeps previously discovered sources when only local discovery succeeds', async () => {
    respond([source('remote')]);
    await useQuotaStore.getState().fetchMagpieQuotas();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ sources: [source('local')], incomplete: true })));
    await useQuotaStore.getState().fetchMagpieQuotas();
    expect(useQuotaStore.getState().results.map((r) => r.providerId)).toEqual(['magpie:remote:claude', 'magpie:local:claude']);
    expect(useQuotaStore.getState().results[0].error).toBe('Magpie discovery is incomplete');
    respond([source('local')]);
    await useQuotaStore.getState().fetchMagpieQuotas();
    expect(useQuotaStore.getState().results.map((r) => r.providerId)).toEqual(['magpie:local:claude']);
  });
  it('discovers separate providers and preserves built-in data and hidden selections', async () => {
    const builtin: ProviderResult = { ...quota('a'), source: undefined, sourceId: undefined, providerId: 'claude' };
    useQuotaStore.setState({ results: [builtin], magpieHiddenProviders: ['magpie:a:claude'] });
    respond([source('a', [quota('a'), quota('a', 'codex')])]);
    await useQuotaStore.getState().fetchMagpieQuotas();
    expect(useQuotaStore.getState().results).toEqual([builtin, quota('a'), quota('a', 'codex')]);
    expect(useQuotaStore.getState().dropdownProviderIds).toEqual(['claude', 'magpie:a:codex']);
  });
  it('keeps failed source readings while replacing unrelated complete sources; successful empty removes them', async () => {
    respond([source('a'), source('b')]);
    await useQuotaStore.getState().fetchMagpieQuotas();
    respond([{ ...source('a', []), error: 'offline' } as ReturnType<typeof source>, source('b', [])]);
    await useQuotaStore.getState().fetchMagpieQuotas();
    expect(useQuotaStore.getState().results).toEqual([{ ...quota('a'), ok: false, error: 'offline' }]);
    respond([]);
    await useQuotaStore.getState().fetchMagpieQuotas();
    expect(useQuotaStore.getState().results).toEqual([]);
  });
  it('keeps the snapshot on transport/schema failure', async () => {
    respond([source('a')]); await useQuotaStore.getState().fetchMagpieQuotas();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ sources: null })));
    await useQuotaStore.getState().fetchMagpieQuotas();
    expect(useQuotaStore.getState().results).toEqual([quota('a')]);
    expect(useQuotaStore.getState().magpieError).toBeTruthy();
  });
  it('keeps the unread dot stable while a session directory changes and its quota refresh fails', async () => {
    const low = quota('a');
    low.usage = { windows: { '5h': {
      usedPercent: 88, remainingPercent: 12, windowSeconds: null, resetAfterSeconds: null,
      resetAt: null, resetAfterFormatted: null, resetAtFormatted: null,
    } } };
    respond([source('a', [low])]);
    const refresh = useQuotaStore.getState().fetchMagpieQuotas;
    const hasUnread = () => selectHasUnreadLowQuota(useQuotaStore.getState());
    await refresh();
    expect(hasUnread()).toBe(true);

    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { finish = resolve; }));
    directory.currentDirectory = '/project-b';
    const pending = refresh();
    expect(hasUnread()).toBe(true);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    finish(Response.json({ sources: [{ ...source('a', []), error: 'offline' }] }));
    await pending;
    expect(hasUnread()).toBe(true);

    respond([source('a', [low])]);
    await refresh();
    expect(hasUnread()).toBe(true);
    useQuotaStore.getState().markLowQuotaRead();
    directory.currentDirectory = '/project-a';
    await refresh();
    expect(hasUnread()).toBe(false);

    respond([]);
    await refresh();
    expect(useQuotaStore.getState().results).toEqual([]);
  });
  it('deduplicates concurrent reads and carries the current directory', async () => {
    const fetch = vi.fn(async (input: string) => {
      expect(String(input)).toContain('directory=%2Fproject-a');
      return Response.json({ sources: [source('a')] });
    });
    vi.stubGlobal('fetch', fetch);
    await Promise.all([useQuotaStore.getState().fetchMagpieQuotas(), useQuotaStore.getState().fetchMagpieQuotas()]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(useQuotaStore.getState().results).toHaveLength(1);
  });
  it('rejects completions from a previous runtime and directory', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { finish = resolve; }));
    const pending = useQuotaStore.getState().fetchMagpieQuotas();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    resetQuotaStoreForRuntimeSwitch();
    finish(Response.json({ sources: [source('old')] })); await pending;
    expect(useQuotaStore.getState().results).toEqual([]);
    queryClient.clear();
    finish = undefined as unknown as typeof finish;
    const next = useQuotaStore.getState().fetchMagpieQuotas();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    directory.currentDirectory = '/project-b';
    finish(Response.json({ sources: [source('wrong-directory')] })); await next;
    expect(useQuotaStore.getState().results).toEqual([]);
  });

  it('refreshes a single Magpie account via POST and preserves sibling accounts and unrelated providers', async () => {
    const aliceWindow = {
      usedPercent: 80, remainingPercent: 20, windowSeconds: null, resetAfterSeconds: null,
      resetAt: null, resetAtFormatted: null, resetAfterFormatted: null, label: '5h',
    };
    const bobWindow = { ...aliceWindow, usedPercent: 30, remainingPercent: 70 };
    const agy: ProviderResult = {
      providerId: 'magpie:a:agy-tui',
      providerName: 'Antigravity (agy TUI) · Magpie',
      source: 'magpie',
      sourceId: 'a',
      upstreamProviderId: 'agy-tui',
      ok: true,
      configured: true,
      fetchedAt: 10,
      usage: {
        windows: { 'Alice · 5h': aliceWindow, 'Bob · 5h': bobWindow },
        accounts: [
          { id: 'acc-alice', name: 'Alice', user: 'alice@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 10, stale: true, windows: { '0:5h': aliceWindow } },
          { id: 'acc-bob', name: 'Bob', user: 'bob@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 10, stale: false, windows: { '0:5h': bobWindow } },
        ],
      },
    };
    const other = quota('a', 'codex');
    useQuotaStore.setState({ results: [agy, other], dropdownProviderIds: ['claude', agy.providerId, other.providerId] });

    const freshAlice = { ...aliceWindow, usedPercent: 15, remainingPercent: 85 };
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      expect(String(input)).toContain('/api/quota/magpie/refresh');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({
        sourceId: 'a',
        provider: 'agy-tui',
        user: 'alice@example.com',
        directory: '/project-a',
      });
      return Response.json({
        sourceId: 'a',
        provider: 'agy-tui',
        user: 'alice@example.com',
        result: {
          ...agy,
          fetchedAt: 20,
          usage: {
            windows: { 'Alice · 5h': freshAlice },
            accounts: [
              { id: 'acc-alice', name: 'Alice', user: 'alice@example.com', plan: 'Pro', kind: 'subscription', from: '', balance: '', readAt: 20, stale: false, windows: { '0:5h': freshAlice } },
            ],
          },
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const ok = await useQuotaStore.getState().refreshMagpieItem({ sourceId: 'a', provider: 'agy-tui', user: 'alice@example.com' });
    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const updatedAgy = useQuotaStore.getState().results.find((item) => item.providerId === 'magpie:a:agy-tui');
    expect(updatedAgy?.usage?.accounts).toHaveLength(2);
    expect(updatedAgy?.usage?.accounts?.[0].stale).toBe(false);
    expect(updatedAgy?.usage?.accounts?.[0].windows['0:5h'].remainingPercent).toBe(85);
    expect(updatedAgy?.usage?.accounts?.[1].windows['0:5h'].remainingPercent).toBe(70);
    expect(useQuotaStore.getState().results.find((item) => item.providerId === 'magpie:a:codex')).toEqual(other);

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'gateway offline' }, { status: 502 })));
    const failed = await useQuotaStore.getState().refreshMagpieItem({ sourceId: 'a', provider: 'agy-tui', user: 'alice@example.com' });
    expect(failed).toBe(false);
    expect(useQuotaStore.getState().magpieError).toBe('gateway offline');
    expect(useQuotaStore.getState().results.find((item) => item.providerId === 'magpie:a:agy-tui')?.usage?.accounts?.[0].windows['0:5h'].remainingPercent).toBe(85);
  });
});
