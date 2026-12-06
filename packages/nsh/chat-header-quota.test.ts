import { describe, expect, test, vi } from 'vitest';
import { createHeaderQuotas, headerQuotaGroup, headerQuotaReset, headerQuotaValue, type HeaderQuotaSnapshot } from './chat-header-quota';
import { buildUsageRingSections } from './usage-ring-core';

const quota = (id = 'magpie:neutral:cursor', sourceId: string | null = 'neutral') => ({
  providerId: id, providerName: 'Neutral provider', configured: true, ok: true, fetchedAt: 100,
  ...(sourceId ? { source: 'magpie', sourceId, upstreamProviderId: 'cursor' } : {}),
  usage: {
    windows: { 'Account Alpha · Weekly': { label: 'Weekly', usedPercent: 8, remainingPercent: 92, resetAt: 2000 }, 'Account Beta · Weekly': { label: 'Weekly', usedPercent: 16, remainingPercent: 84, resetAt: 2000 } },
    accounts: [{ name: 'Account Alpha', user: 'not-for-render', stale: false }, { name: 'Account Beta', stale: false }],
  },
});
const source = () => ({ sources: [{ id: 'neutral', name: 'Neutral', results: [quota()] }] });

describe('Native header quotas use Host provider/aggregate contracts', () => {
  test('account headings and authoritative usage/remaining/reset labels match mobile grouping', () => {
    const group = headerQuotaGroup(quota(), {}, 1000)!;
    expect(group.rows.map(row => row.accountHeading)).toEqual(['Account Alpha', 'Account Beta']);
    expect(headerQuotaValue(group.rows[0], 'usage')).toBe('8%');
    expect(headerQuotaValue(group.rows[0], 'remaining')).toBe('92%');
    expect(group.rows[0].window.resetAt).toBe(2000);
    expect(JSON.stringify(group)).not.toContain('not-for-render');
    expect(group.stale).toBe(false);
  });
  test('keeps Cursor rings and same-named credit rows attached to their Host account', () => {
    const value = quota();
    const windows = Object.fromEntries([['alpha', '$14 / $100'], ['beta', '$27 / $100']].flatMap(([account, credit], accountIndex) => {
      const owner = { accountIndex, accountName: 'Team' };
      return [
        [`${account}:models`, { ...owner, label: 'Cursor Models', usedPercent: accountIndex * 10 }],
        [`${account}:total`, { ...owner, label: 'Total', usedPercent: accountIndex * 20 }],
        [`${account}:credit`, { ...owner, label: 'Free credit', valueLabel: credit }],
      ];
    }));
    const group = headerQuotaGroup({ ...value, usage: { ...value.usage, windows } })!;
    const sections = buildUsageRingSections(group.rows, 'usage');
    expect(sections.map(section => ({
      heading: section.heading,
      rings: section.rings.map(ring => [ring.ringName, ring.percent]),
      credits: section.overflowRows.map(row => row.valueLabel),
    }))).toEqual([
      { heading: 'Team', rings: [['Total', 0], ['Cursor Models', 0]], credits: ['$14 / $100'] },
      { heading: 'Team', rings: [['Total', 20], ['Cursor Models', 10]], credits: ['$27 / $100'] },
    ]);
  });
  test('missing/unlimited/failed/stale/expired data never fabricates zero or a new quota window', () => {
    const value = quota();
    const group = headerQuotaGroup({ ...value, ok: false, error: 'Upstream unavailable', usage: { ...value.usage, windows: { missing: {}, unlimited: { valueLabel: '∞' }, expired: { usedPercent: 63, resetAt: 500 } } } }, {}, 1000)!;
    expect(headerQuotaValue(group.rows[0], 'usage')).toBe('—');
    expect(headerQuotaValue(group.rows[0], 'remaining')).toBe('—');
    expect(headerQuotaValue(group.rows[1], 'usage')).toBe('∞');
    expect(group.rows[2]).toMatchObject({ stale: true, window: { usedPercent: 63, resetAt: 500 } });
    expect(group.error).toBe('Upstream unavailable');
    expect(group.stale).toBe(true);
    expect(headerQuotaReset({ ...group.rows[0].window, resetAfterFormatted: 'Later' }, 'auto')).toBe('Later');
    expect(headerQuotaGroup({ providerId: 'codex', configured: false, ok: true })).toBeNull();
  });
  test('selected model filters apply to model windows, not unrelated account windows', () => {
    const value = quota();
    const group = headerQuotaGroup({ ...value, usage: { ...value.usage, models: { 'gemini/model-a': { windows: { weekly: { usedPercent: 23 } } }, 'model-b': { windows: { weekly: { usedPercent: 57 } } } } } }, { [value.providerId]: ['gemini/model-a'] }, 1000)!;
    expect(group.rows).toHaveLength(3);
    expect(group.rows[2]).toMatchObject({ subtitle: 'model-a', window: { usedPercent: 23 } });
  });
  test('reset formatting obeys UI locale instead of silently inheriting an English system locale', () => {
    const reset = new Date(2030, 0, 2, 13, 5).getTime(), now = new Date(2030, 0, 1, 12).getTime();
    const window = { usedPercent: null, remainingPercent: null, resetAt: reset, resetAfterSeconds: null, resetAtFormatted: null, resetAfterFormatted: null, windowSeconds: null };
    expect(headerQuotaReset(window, '24h', now, 'zh-CN')).toBe('明天 13:05');
    expect(headerQuotaReset(window, '24h', now, 'zh-CN')).not.toMatch(/Jan|Wed/);
    expect(headerQuotaReset(window, '24h', now, 'en-US')).toBe('tomorrow 13:05');
    expect(headerQuotaReset({ ...window, resetAt: now + 20 * 60_000 }, '24h', now, 'en-US')).toBe('in 20 minutes');
    expect(headerQuotaReset({ ...window, resetAt: now + 2 * 3_600_000 }, '24h', now, 'en-US')).toBe('in 2 hours');
  });
  test('one aggregate GET, configured-provider-only reads, settings filters, and explicit refresh bypass', async () => {
    let latest: HeaderQuotaSnapshot | undefined;
    const read = vi.fn(async (path: string) => {
      if (path === '/api/config/settings') return { usageDropdownProviders: ['codex'], usageProviderOrder: ['missing', 'magpie:neutral:cursor', 'codex'], usageDisplayMode: 'remaining', timeFormatPreference: '24h' };
      if (path === '/api/quota/providers') return { providers: ['codex', 'claude', 'unsupported'] };
      if (path === '/api/quota/codex') return quota('codex', null);
      if (path.startsWith('/api/quota/magpie?')) return source();
      throw new Error('Unexpected route');
    });
    const controller = createHeaderQuotas({ directory: '/workspace/a b', read, current: () => true, now: () => 1000, changed: value => { latest = value; } });
    await Promise.all([controller.refresh(), controller.refresh()]);
    expect(read).toHaveBeenCalledTimes(4);
    expect(read.mock.calls.some(([path]) => path === '/api/quota/claude')).toBe(false);
    expect(latest).toMatchObject({ displayMode: 'remaining', timeFormat: '24h', errors: [], loaded: true, loading: false });
    expect(latest?.groups.map(group => [group.id, group.name])).toEqual([['magpie:neutral:cursor', 'Neutral provider'], ['codex', 'Codex']]);
    await controller.refresh(true);
    expect(read.mock.calls.some(([path]) => path === '/api/quota/magpie?directory=%2Fworkspace%2Fa%20b&refresh=1')).toBe(true);
  });
  test('remote project refresh uses only the quota routes allowed by the Host gateway', async () => {
    let latest: HeaderQuotaSnapshot | undefined;
    const read = vi.fn(async (path: string) => {
      if (path === '/api/config/settings') return { usageDropdownProviders: ['codex'], usageDisplayMode: 'remaining' };
      if (path === '/api/quota/magpie?directory=%2Fremote%2Fproject') return source();
      if (path === '/api/quota/codex') return quota('codex', null);
      throw new Error('Unexpected remote quota route');
    });
    const controller = createHeaderQuotas({ directory: '/remote/project', remote: true, read, current: () => true, now: () => 1000, changed: value => { latest = value; } });
    await controller.refresh(true);
    expect(read.mock.calls.flat()).toEqual(['/api/config/settings', '/api/quota/magpie?directory=%2Fremote%2Fproject', '/api/quota/codex']);
    expect(latest).toMatchObject({ displayMode: 'remaining', errors: [] });
    expect(latest?.groups.map(group => group.id)).toEqual(expect.arrayContaining(['codex', 'magpie:neutral:cursor']));
  });
  test('mobile dropdown/hidden-provider contract yields Cursor Magpie then Codex Magpie, not raw configured providers', async () => {
    let latest: HeaderQuotaSnapshot | undefined;
    const read = vi.fn(async (path: string) => {
      if (path === '/api/config/settings') return { usageDropdownProviders: [], magpieHiddenProviders: ['magpie:neutral:zcode', 'magpie:neutral:workbuddy'] };
      if (path === '/api/quota/providers') return { providers: ['xai', 'codex'] };
      if (path.startsWith('/api/quota/magpie?')) return { sources: [{ id: 'neutral', name: 'Neutral', results: ['cursor', 'codex', 'zcode', 'workbuddy'].map(id => ({ ...quota(`magpie:neutral:${id}`), upstreamProviderId: id })) }] };
      throw new Error('A filtered provider must not be requested');
    });
    const controller = createHeaderQuotas({ directory: '/workspace', current: () => true, now: () => 1000, read, changed: value => { latest = value; } });
    await controller.refresh();
    expect(latest?.groups.map(group => group.id)).toEqual(['magpie:neutral:cursor', 'magpie:neutral:codex']);
    expect(read).toHaveBeenCalledTimes(3);
    expect(latest?.errors).toEqual([]);
  });
  test('transient aggregate failure retains last complete accounts; successful empty clears them', async () => {
    let phase = 0, now = 1000, latest: HeaderQuotaSnapshot | undefined;
    const read = vi.fn(async (path: string) => {
      if (path === '/api/config/settings') return {};
      if (path === '/api/quota/providers') return { providers: [] };
      if (phase === 1) throw new Error('offline');
      return phase === 2 ? { sources: [] } : source();
    });
    const controller = createHeaderQuotas({ directory: '/workspace', current: () => true, now: () => now, changed: value => { latest = value; }, read });
    await controller.refresh();
    await controller.refresh();
    expect(read).toHaveBeenCalledTimes(3);
    now += 10_000;
    phase = 1; await controller.refresh();
    expect(latest?.groups[0]).toMatchObject({ stale: true, rows: [{ window: { usedPercent: 8 } }, { window: { usedPercent: 16 } }] });
    expect(latest?.errors).toEqual(['offline']);
    phase = 2; await controller.refresh();
    expect(latest?.groups).toEqual([]);
    expect(latest?.errors).toEqual([]);
    await controller.refresh();
    expect(read).toHaveBeenCalledTimes(9);
  });
  test('source failure, malformed source result and incomplete discovery preserve prior source identity', async () => {
    let phase = 0, latest: HeaderQuotaSnapshot | undefined;
    const controller = createHeaderQuotas({ directory: '/workspace', current: () => true, now: () => 1000, changed: value => { latest = value; }, read: async path => {
      if (path === '/api/config/settings') return {};
      if (path === '/api/quota/providers') return { providers: [] };
      if (phase === 1) return { sources: [{ id: 'neutral', name: 'Neutral', results: [], error: 'source offline' }] };
      if (phase === 2) return { sources: [{ id: 'neutral', name: 'Neutral', results: [{ wrong: true }] }] };
      if (phase === 3) return { sources: [], incomplete: true };
      return source();
    } });
    await controller.refresh();
    for (phase = 1; phase <= 3; phase++) {
      await controller.refresh(true);
      expect(latest?.groups).toHaveLength(1);
      expect(latest?.groups[0].rows).toHaveLength(2);
      expect(latest?.groups[0].stale).toBe(true);
    }
  });
  test('hidden dynamic providers stay hidden and a failing native provider does not remove the aggregate', async () => {
    let hidden = false, latest: HeaderQuotaSnapshot | undefined;
    const controller = createHeaderQuotas({ directory: '/workspace', current: () => true, now: () => 1000, changed: value => { latest = value; }, read: async path => {
      if (path === '/api/config/settings') return { magpieHiddenProviders: hidden ? ['magpie:neutral:cursor'] : [] };
      if (path === '/api/quota/providers') return { providers: ['codex'] };
      if (path === '/api/quota/codex') throw new Error('provider offline');
      return source();
    } });
    await controller.refresh();
    expect(latest?.groups.some(group => group.id === 'codex')).toBe(false);
    expect(latest?.errors).toContain('provider offline');
    expect(latest?.groups.find(group => group.sourceId === 'neutral')?.rows).toHaveLength(2);
    hidden = true; await controller.refresh(true);
    expect(latest?.groups.some(group => group.sourceId === 'neutral')).toBe(false);
  });
  test('a configured provider error without quota rows retains the last reading', async () => {
    let failed = false, latest: HeaderQuotaSnapshot | undefined;
    const controller = createHeaderQuotas({ directory: '/workspace', current: () => true, changed: value => { latest = value; }, read: async path => {
      if (path === '/api/config/settings') return {};
      if (path === '/api/quota/providers') return { providers: ['codex'] };
      if (path === '/api/quota/codex') return failed ? { providerId: 'codex', configured: true, ok: false, error: 'Provider offline' } : quota('codex', null);
      return { sources: [] };
    } });
    await controller.refresh();
    failed = true;
    await controller.refresh(true);
    expect(latest?.groups[0]).toMatchObject({ id: 'codex', stale: true, error: 'Provider offline', rows: [{ window: { usedPercent: 8 } }, { window: { usedPercent: 16 } }] });
  });
  test('credential expiry explicitly clears prior account data but surfaces the Host failure', async () => {
    let expired = false, latest: HeaderQuotaSnapshot | undefined;
    const controller = createHeaderQuotas({ directory: '/workspace', current: () => true, now: () => 1000, changed: value => { latest = value; }, read: async path => {
      if (path === '/api/config/settings') return {};
      if (path === '/api/quota/providers') return { providers: [] };
      return expired ? { sources: [{ id: 'neutral', name: 'Neutral', results: [], clearPrevious: true, error: 'Magpie quota access denied' }] } : source();
    } });
    await controller.refresh();
    expired = true; await controller.refresh(true);
    expect(latest?.groups).toEqual([]);
    expect(latest?.errors).toEqual(['Magpie quota access denied']);
  });
  test('Host/page fence discards late account-bearing responses, and disposal prevents all later reads', async () => {
    let current = true;
    const pending: ((value: unknown) => void)[] = [], changed = vi.fn();
    const read = vi.fn(() => new Promise(done => pending.push(done)));
    const controller = createHeaderQuotas({ directory: '/workspace', current: () => current, read, changed });
    const flight = controller.refresh();
    current = false; controller.dispose();
    pending.forEach(done => done(source()));
    await flight;
    await controller.refresh();
    expect(read).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls[0][0].groups).toEqual([]);
  });
  test('refreshMagpieItem refreshes one account in place, preserves sibling accounts, and keeps prior data on failure', async () => {
    const writes: Array<{ path: string; method: string; body: unknown }> = [];
    let failRefresh = false;
    let latest: HeaderQuotaSnapshot | undefined;
    const makeWindow = (usedPercent: number) => ({
      usedPercent, remainingPercent: 100 - usedPercent, windowSeconds: 18000,
      resetAfterSeconds: 3600, resetAt: 10_000, resetAtFormatted: null, resetAfterFormatted: null,
      label: '5 hours',
    });
    const initialAgy = {
      providerId: 'magpie:gw:agy-tui',
      providerName: 'Antigravity (agy TUI) · Magpie',
      source: 'magpie',
      sourceId: 'gw',
      upstreamProviderId: 'agy-tui',
      ok: true,
      configured: true,
      fetchedAt: 1000,
      usage: {
        windows: { 'Alice · 5 hours': makeWindow(60), 'Bob · 5 hours': makeWindow(30) },
        accounts: [
          { id: 'acc-alice', name: 'Alice', user: 'alice@example.com', plan: '', kind: 'subscription', from: '', balance: '', readAt: 1000, stale: true, manualRefresh: true, windows: { '0:5 hours': makeWindow(60) } },
          { id: 'acc-bob', name: 'Bob', user: 'bob@example.com', plan: '', kind: 'subscription', from: '', balance: '', readAt: 1000, stale: false, windows: { '0:5 hours': makeWindow(30) } },
        ],
      },
    };
    const controller = createHeaderQuotas({
      directory: '/workspace/demo',
      current: () => true,
      now: () => 2000,
      changed: value => { latest = value; },
      read: async path => {
        if (path === '/api/config/settings') return {};
        if (path === '/api/quota/providers') return { providers: [] };
        return { sources: [{ id: 'gw', name: 'Magpie', results: [initialAgy] }] };
      },
      write: async (path, method, body) => {
        writes.push({ path, method, body });
        if (failRefresh) throw new Error('gateway offline');
        return {
          sourceId: 'gw',
          provider: 'agy-tui',
          user: 'alice@example.com',
          result: {
            ...initialAgy,
            fetchedAt: 2000,
            usage: {
              windows: { 'Alice · 5 hours': makeWindow(15) },
              accounts: [
                { id: 'acc-alice', name: 'Alice', user: 'alice@example.com', plan: '', kind: 'subscription', from: '', balance: '', readAt: 2000, stale: false, windows: { '0:5 hours': makeWindow(15) } },
              ],
            },
          },
        };
      },
    });
    await controller.refresh();
    expect(latest?.groups[0]).toMatchObject({
      id: 'magpie:gw:agy-tui',
      refreshKey: 'magpie:gw:agy-tui',
      rows: [
        { accountHeading: 'Alice', refreshKey: 'magpie:gw:agy-tui#0', window: { usedPercent: 60 }, stale: true },
        { accountHeading: 'Bob', window: { usedPercent: 30 }, stale: false },
      ],
    });
    expect(latest?.groups[0].rows[1].refreshKey).toBeUndefined();
    expect(JSON.stringify(latest?.groups[0])).not.toContain('alice@example.com');

    const ok = await controller.refreshMagpieItem('magpie:gw:agy-tui#0');
    expect(ok).toBe(true);
    expect(writes).toEqual([{
      path: '/api/quota/magpie/refresh?directory=%2Fworkspace%2Fdemo',
      method: 'POST',
      body: { sourceId: 'gw', provider: 'agy-tui', user: 'alice@example.com' },
    }]);
    expect(latest?.groups[0].rows).toMatchObject([
      { accountHeading: 'Alice', refreshKey: 'magpie:gw:agy-tui#0', window: { usedPercent: 15 }, stale: false },
      { accountHeading: 'Bob', window: { usedPercent: 30 }, stale: false },
    ]);
    expect(latest?.groups[0].rows[1].refreshKey).toBeUndefined();
    expect(latest?.refreshingKeys).toEqual([]);

    failRefresh = true;
    const failed = await controller.refreshMagpieItem('magpie:gw:agy-tui#0');
    expect(failed).toBe(false);
    expect(latest?.itemError).toBe('gateway offline');
    expect(latest?.groups[0].rows[0].window.usedPercent).toBe(15);
  });
});
