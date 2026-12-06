import { describe, expect, it, vi } from 'vitest';
vi.mock('./magpie-local.js', () => ({ discoverLocalMagpie: async () => ({ urls: [], incomplete: false }) }));
import { fetchMagpieQuotas, magpieBaseURL, projectMagpieQuotas, refreshMagpieQuota } from './magpie.js';

const info = { name: 'magpie', version: '1', apis: ['/v1/magpie/quotas'] };
const report = { object: 'list', data: [
  { provider: 'claude', name: 'Claude', kind: 'subscription', user: 'account-a', windows: [{ name: '5h', used: 20, remaining: 80, resetsAt: '2026-10-18T12:00:00Z' }] },
  { provider: 'claude', name: 'Claude', kind: 'subscription', user: 'account-b', windows: [{ name: '5h', used: 75, remaining: 25 }] },
  { provider: 'custom', name: 'Custom', kind: 'balance', balance: '$12.34', windows: [] },
] };
const source = { id: 'instance', name: 'Gateway' };

describe('Magpie discovery and quota adapter', () => {
  it('silently connects a locally discovered gateway even when OpenCode discovery fails', async () => {
    const calls = [];
    const result = await fetchMagpieQuotas({
      loadProviders: async () => { throw new Error('service unavailable'); }, loadCredentials: async () => ({}),
      discoverLocal: async () => ({ urls: ['http://127.0.0.1:43210'], incomplete: false }),
      fetchImpl: async (url, options) => {
        calls.push(url);
        expect(options.headers.Authorization).toBeUndefined();
        return Response.json(url.includes('/magpie/quotas') ? report : info);
      },
    });
    expect(result.incomplete).toBe(true);
    expect(result.sources[0].results).toHaveLength(2);
    expect(calls).toEqual(['http://127.0.0.1:43210/v1', 'http://127.0.0.1:43210/v1/magpie/quotas?kept=1']);
  });
  it('does not duplicate a configured gateway or accept another service at a saved local port', async () => {
    const calls = [];
    const result = await fetchMagpieQuotas({
      loadProviders: async () => ({ custom: { settings: { baseURL: 'http://127.0.0.1:43210/v1' } } }), loadCredentials: async () => ({}),
      discoverLocal: async () => ({ urls: ['http://127.0.0.1:43210', 'http://127.0.0.1:43211'], incomplete: false }),
      fetchImpl: async (url) => { calls.push(url); return Response.json(url.includes(':43211') ? { name: 'other' } : url.includes('/magpie/quotas') ? report : info); },
    });
    expect(result.sources.flatMap((s) => s.results)).toHaveLength(2);
    expect(calls.filter((url) => url.includes('/magpie/quotas'))).toHaveLength(1);
  });
  it('preserves proxy prefixes and rejects credential-bearing URLs', () => {
    expect(magpieBaseURL('http://gateway.test:9876')).toBe('http://gateway.test:9876/v1');
    expect(magpieBaseURL('https://gateway.example/proxy/v1/')).toBe('https://gateway.example/proxy/v1');
    expect(magpieBaseURL('https://gateway.example/proxy')).toBe('https://gateway.example/proxy/v1');
    for (const url of ['file:///etc/passwd', 'https://user:secret@example.com', 'https://example.com?token=secret']) expect(() => magpieBaseURL(url)).toThrow();
  });

  it('keeps independent providers, accounts, every reset, balances and unknown periods', () => {
    const results = projectMagpieQuotas(report, source, Date.parse('2026-10-18T11:00:00Z'));
    expect(results).toHaveLength(2);
    expect(results[0].providerId).toBe('magpie:instance:claude');
    expect(results[0].usage.accounts).toHaveLength(2);
    const windows = Object.values(results[0].usage.windows);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({ usedPercent: 20, remainingPercent: 80, resetAfterSeconds: 3600, resetAt: Date.parse('2026-10-18T12:00:00Z'), windowSeconds: null, disablePace: true });
    expect(Object.values(results[1].usage.windows)[0]).toMatchObject({ valueLabel: '$12.34', usedPercent: null });
  });

  it('keeps the ZCode sign-in hint in account details instead of compact quota metrics', () => {
    const hint = { name: "ZCode gift plans (-Trial models) need ZCode's sign-in", used: 0,
      display: 'not read with an API key: add the account with a ZCode sign-in' };
    const [result] = projectMagpieQuotas({ object: 'list', data: [{
      provider: 'zcode', name: 'ZCode', kind: 'subscription', windows: [
        { name: '5 hours', used: 0 },
        { name: 'MCP · Month', used: 0, display: '0 / 1000', limit: 1000 }, hint,
      ],
    }] }, source);
    expect(Object.values(result.usage.windows).map((window) => window.label)).toEqual(['5 hours', 'MCP · Month']);
    expect(Object.values(result.usage.accounts[0].windows).at(-1).valueLabel).toBe(hint.display);
    expect(result.ok).toBe(true);
  });

  it('keeps pools, and leaves text rows and wallet balances without a share like Magpie', () => {
    const [result] = projectMagpieQuotas({ object: 'list', data: [{
      provider: 'agy', name: 'Antigravity', kind: 'subscription', windows: [
        { name: '5 hours', used: 40, remaining: 60, pool: 'Gemini' },
        { name: 'Credits', used: 0, text: true, display: 'Used up' },
        { name: 'Wallet', used: 0, balance: 12.5, unit: 'USD' },
      ],
    }] }, source);
    const [pooled, text, wallet] = Object.values(result.usage.windows);
    expect(pooled).toMatchObject({ usedPercent: 40, pool: 'Gemini' });
    expect(text).toMatchObject({ usedPercent: null, remainingPercent: null, valueLabel: 'Used up' });
    expect(wallet).toMatchObject({ usedPercent: null, valueLabel: '12.5 USD' });
  });

  it('isolates account errors and distinguishes unlimited, stale and malformed data', () => {
    const data = structuredClone(report);
    data.data[1].error = 'sensitive upstream response';
    data.data[1].asOf = '2026-10-17T11:00:00Z';
    data.data[0].windows[0].unlimited = true;
    const results = projectMagpieQuotas(data, source);
    expect(results[0].ok).toBe(false);
    expect(results[0].usage.accounts[1].stale).toBe(true);
    expect(results[0].usage.accounts[0].manualRefresh).toBeUndefined();
    expect(results[0].usage.accounts[1].manualRefresh).toBeUndefined();
    expect(Object.values(results[0].usage.windows)[0]).toMatchObject({ valueLabel: '∞', usedPercent: null });
    expect(JSON.stringify(results)).not.toContain('sensitive');
    expect(() => projectMagpieQuotas({ data: null }, source)).toThrow();
    expect(projectMagpieQuotas({ object: 'list', data: [] }, source)).toEqual([]);
  });

  it('marks only readWhenAsked, readDeferred, and not-read-yet accounts with manualRefresh', () => {
    const payload = {
      object: 'list',
      data: [
        { provider: 'cursor', name: 'Cursor', kind: 'subscription', user: 'auto@example.com', windows: [{ name: '5h', used: 10, remaining: 90 }] },
        { provider: 'agy-tui', name: 'Antigravity (agy TUI)', kind: 'subscription', user: 'API key …7094', readWhenAsked: true, asOf: '2026-10-17T11:00:00Z', windows: [{ name: '5h', used: 5, remaining: 95 }] },
        { provider: 'claude', name: 'Claude Code', kind: 'subscription', user: 'saved@example.com', readDeferred: true, asOf: '2026-10-17T11:00:00Z', windows: [{ name: '5h', used: 20, remaining: 80 }] },
        { provider: 'claude', name: 'Claude Code', kind: 'subscription', user: 'unread@example.com', error: "not read yet: refresh this account's card to have Claude Code's /usage read it", windows: [] },
      ],
    };
    const results = projectMagpieQuotas(payload, source);
    const cursor = results.find((item) => item.upstreamProviderId === 'cursor');
    const agy = results.find((item) => item.upstreamProviderId === 'agy-tui');
    const claude = results.find((item) => item.upstreamProviderId === 'claude');
    expect(cursor?.usage.accounts[0].manualRefresh).toBeUndefined();
    expect(agy?.usage.accounts[0].manualRefresh).toBe(true);
    expect(claude?.usage.accounts.map((account) => account.manualRefresh)).toEqual([true, true]);
  });

  it('identifies renamed providers by protocol, deduplicates a gateway, and keeps credential scopes separate', async () => {
    const calls = [];
    const result = await fetchMagpieQuotas({
      refresh: true,
      loadProviders: async () => ({ renamed: { settings: { baseURL: 'http://gateway.test:9876/prefix/v1' } },
        duplicate: { settings: { baseURL: 'http://gateway.test:9876/prefix/v1/' } },
        restricted: { settings: { baseURL: 'http://gateway.test:9876/prefix/v1' } },
        other: { settings: { baseURL: 'http://ordinary.test/v1' } } }),
      loadCredentials: async () => ({ renamed: { type: 'api', key: 'scope-one' }, duplicate: { type: 'api', key: 'scope-one' }, restricted: { type: 'api', key: 'scope-two' } }),
      fetchImpl: async (url, options) => {
        calls.push({ url, auth: options.headers.Authorization, redirect: options.redirect });
        return Response.json(url.includes('ordinary') ? { name: 'other' } : url.endsWith('/quotas') ? report : info);
      },
    });
    expect(calls.filter((c) => c.url.endsWith('/quotas'))).toHaveLength(2);
    expect(calls.every((c) => c.redirect === 'error')).toBe(true);
    expect(result.sources.flatMap((s) => s.results)).toHaveLength(4);
    expect(new Set(result.sources.flatMap((s) => s.results.map((r) => r.providerId))).size).toBe(4);
    expect(JSON.stringify(result)).not.toContain('scope-one');
  });

  it('does not turn denied access or unavailable gateways into empty success', async () => {
    const result = await fetchMagpieQuotas({
      refresh: true,
      loadProviders: async () => ({ magpie: { settings: { baseURL: 'http://gateway.test/v1' } } }),
      loadCredentials: async () => ({}),
      fetchImpl: async (url) => url.endsWith('/quotas') ? new Response('secret', { status: 403 }) : Response.json(info),
    });
    expect(result.sources[0]).toMatchObject({ identified: true, error: 'Magpie quota access denied (check gateway key permissions)' });
    await expect(fetchMagpieQuotas({ loadProviders: async () => { throw new Error('offline'); }, loadCredentials: async () => ({}) })).resolves.toMatchObject({ incomplete: true });
  });

  it('bounds discovery concurrency and avoids quota fanout with 100 accounts', async () => {
    let active = 0; let peak = 0; let requests = 0;
    const providers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, { settings: { baseURL: `http://gateway-${i}.test/v1` } }]));
    await fetchMagpieQuotas({ refresh: true, loadProviders: async () => providers, loadCredentials: async () => ({}), fetchImpl: async (url) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      if (url.endsWith('/quotas')) requests++;
      return Response.json(url.endsWith('/quotas') ? { object: 'list', data: Array.from({ length: 100 }, (_, i) => ({ ...report.data[0], user: `account-${i}` })) } : info);
    } });
    expect(peak).toBeLessThanOrEqual(4);
    expect(requests).toBe(12);
  });

  it('uses kept snapshots on opening and labels fallback readings after failed refresh', async () => {
    const calls = [];
    const options = { manualURL: 'http://gateway.test/proxy', loadProviders: async () => ({}), loadCredentials: async () => ({}),
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.endsWith('/quotas')) throw new Error('timeout');
        return Response.json(url.endsWith('?kept=1') ? report : info);
      } };
    const snapshot = await fetchMagpieQuotas(options);
    expect(snapshot.sources[0].results).toHaveLength(2);
    expect(calls).toEqual(['http://gateway.test/proxy/v1', 'http://gateway.test/proxy/v1/magpie/quotas?kept=1']);
    const refreshed = await fetchMagpieQuotas({ ...options, refresh: true });
    expect(refreshed.sources[0].error).toContain('last reading');
    expect(refreshed.sources[0].results[0].usage.accounts.every((a) => a.stale)).toBe(true);
  });

  it('refreshes only the requested Magpie provider or account without widening scope', async () => {
    const calls = [];
    const loadProviders = async () => ({
      primary: { settings: { baseURL: 'http://primary.test/proxy/v1' } },
      secondary: { settings: { baseURL: 'http://secondary.test/v1' } },
    });
    const loadCredentials = async () => ({
      primary: { type: 'api', key: 'primary-key' },
      secondary: { type: 'api', key: 'secondary-key' },
    });
    const keptPayload = {
      object: 'list',
      data: [
        { provider: 'agy-tui', name: 'Antigravity (agy TUI)', kind: 'subscription', user: 'alice@example.com', windows: [{ name: '5h', used: 35, remaining: 65 }] },
        { provider: 'agy-tui', name: 'Antigravity (agy TUI)', kind: 'subscription', user: 'bob@example.com', windows: [{ name: '5h', used: 80, remaining: 20 }] },
        { provider: 'office/codex', name: 'Codex · office', kind: 'subscription', user: 'team@example.com', windows: [{ name: '5h', used: 10, remaining: 90 }] },
      ],
    };
    const initial = await fetchMagpieQuotas({
      loadProviders,
      loadCredentials,
      fetchImpl: async (url) => Response.json(url.includes('/magpie/quotas') ? keptPayload : info),
    });
    const primarySourceId = initial.sources[0].id;

    const refreshedAccount = await refreshMagpieQuota({
      sourceId: primarySourceId,
      provider: 'agy-tui',
      user: 'alice@example.com',
      loadProviders,
      loadCredentials,
      fetchImpl: async (url, options = {}) => {
        calls.push({ url, method: options.method ?? 'GET', auth: options.headers?.Authorization });
        if (options.method === 'POST') return Response.json({ object: 'list', data: [] });
        return Response.json(url.includes('/magpie/quotas?kept=1') ? keptPayload : info);
      },
    });
    expect(calls).toEqual([
      { url: 'http://primary.test/proxy/v1', method: 'GET', auth: 'Bearer primary-key' },
      { url: 'http://primary.test/proxy/v1/magpie/quotas/refresh?provider=agy-tui&user=alice%40example.com', method: 'POST', auth: 'Bearer primary-key' },
      { url: 'http://primary.test/proxy/v1/magpie/quotas?kept=1', method: 'GET', auth: 'Bearer primary-key' },
    ]);
    expect(refreshedAccount.result.providerId).toBe(`magpie:${primarySourceId}:agy-tui`);
    expect(refreshedAccount.result.usage.accounts.map((a) => a.user)).toEqual(['alice@example.com']);

    calls.length = 0;
    const refreshedRemoteProvider = await refreshMagpieQuota({
      sourceId: primarySourceId,
      provider: 'office/codex',
      loadProviders,
      loadCredentials,
      fetchImpl: async (url, options = {}) => {
        calls.push({ url, method: options.method ?? 'GET' });
        if (options.method === 'POST') return Response.json({ object: 'list', data: [] });
        return Response.json(url.includes('/magpie/quotas?kept=1') ? keptPayload : info);
      },
    });
    expect(calls[1]).toEqual({
      url: 'http://primary.test/proxy/v1/magpie/quotas/refresh?provider=office%2Fcodex',
      method: 'POST',
    });
    expect(refreshedRemoteProvider.result.upstreamProviderId).toBe('office/codex');
  });

  it('rejects missing targets, old gateways, and permission errors safely on single-item refresh', async () => {
    await expect(refreshMagpieQuota({ sourceId: 'abc', provider: '' })).rejects.toMatchObject({ status: 400, code: 'INVALID_MAGPIE_REFRESH' });
    const loadProviders = async () => ({ magpie: { settings: { baseURL: 'http://gateway.test/v1' } } });
    const loadCredentials = async () => ({});
    const initial = await fetchMagpieQuotas({
      loadProviders,
      loadCredentials,
      fetchImpl: async (url) => Response.json(url.includes('/magpie/quotas') ? report : info),
    });
    const sourceId = initial.sources[0].id;

    await expect(refreshMagpieQuota({
      sourceId: 'unknown-source', provider: 'claude', loadProviders, loadCredentials,
      fetchImpl: async () => Response.json(info),
    })).rejects.toMatchObject({ status: 404, code: 'SOURCE_NOT_FOUND' });

    await expect(refreshMagpieQuota({
      sourceId, provider: 'agy-tui', loadProviders, loadCredentials,
      fetchImpl: async (url, options = {}) => options.method === 'POST'
        ? new Response('not found', { status: 404 })
        : Response.json(info),
    })).rejects.toMatchObject({ status: 501, code: 'UNSUPPORTED_REFRESH' });

    await expect(refreshMagpieQuota({
      sourceId, provider: 'agy-tui', loadProviders, loadCredentials,
      fetchImpl: async (url, options = {}) => options.method === 'POST'
        ? new Response('secret upstream detail', { status: 403 })
        : Response.json(info),
    })).rejects.toMatchObject({ status: 403, code: 'ACCESS_DENIED', clearPrevious: true });
  });
});
