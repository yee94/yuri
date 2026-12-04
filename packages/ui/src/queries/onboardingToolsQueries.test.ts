import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
const transport = vi.hoisted(() => ({ current: 'host-a' }));

vi.mock('@/lib/runtime-fetch', () => ({
  runtimeFetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('@/lib/runtime-switch', () => ({
  getRuntimeTransportIdentity: () => transport.current,
}));

import {
  onboardingDesktopToolsQueryKey,
  onboardingDesktopToolsQueryOptions,
} from './onboardingToolsQueries';

afterEach(() => {
  fetchMock.mockReset();
  transport.current = 'host-a';
});

describe('onboarding desktop tools queries', () => {
  it('scopes query keys by transport identity and isolates cache across transports', async () => {
    expect(onboardingDesktopToolsQueryKey()).toEqual([
      'yuri',
      'onboarding',
      'desktop-tools',
      'host-a',
    ]);
    expect(onboardingDesktopToolsQueryKey('host-b')).toEqual([
      'yuri',
      'onboarding',
      'desktop-tools',
      'host-b',
    ]);

    const client = new QueryClient();
    const hostAOptions = onboardingDesktopToolsQueryOptions('host-a');
    const hostBOptions = onboardingDesktopToolsQueryOptions('host-b');

    expect(hostAOptions.staleTime).toBe(30_000);
    expect(hostAOptions.gcTime).toBe(5 * 60_000);
    expect(hostAOptions.refetchOnWindowFocus).toBe(false);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ tools: { 'ego-lite': 'installed', cue: 'missing' } }), {
        status: 200,
      }),
    );

    const data = await client.fetchQuery(hostAOptions);
    expect(data).toEqual({ tools: { 'ego-lite': 'installed', cue: 'missing' } });
    expect(client.getQueryData(hostAOptions.queryKey)).toEqual(data);
    expect(client.getQueryData(hostBOptions.queryKey)).toBeUndefined();
    client.clear();
  });

  it('forwards the query AbortSignal to runtimeFetch and parses valid tri-state responses', async () => {
    const client = new QueryClient();
    const options = onboardingDesktopToolsQueryOptions('host-a');

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ tools: { 'ego-lite': 'unknown', cue: 'installed' } }), {
        status: 200,
      }),
    );

    const result = await client.fetchQuery(options);
    expect(result).toEqual({ tools: { 'ego-lite': 'unknown', cue: 'installed' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/yuri/onboarding/desktop-tools',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    client.clear();
  });

  it('rejects HTTP errors without faking missing and preserves prior cached data', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const options = onboardingDesktopToolsQueryOptions('host-a');

    const initial = { tools: { 'ego-lite': 'installed' as const, cue: 'missing' as const } };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(initial), { status: 200 }));
    await expect(client.fetchQuery(options)).resolves.toEqual(initial);

    for (const status of [401, 403, 404, 500]) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'failed' }), { status }));
      await expect(client.fetchQuery({ ...options, staleTime: 0 })).rejects.toThrow();
      expect(client.getQueryData(options.queryKey)).toEqual(initial);
    }

    client.clear();
  });

  it('rejects malformed payloads and never turns them into fake missing statuses', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const options = onboardingDesktopToolsQueryOptions('host-a');

    const invalidBodies = [
      'not-json',
      JSON.stringify(null),
      JSON.stringify({}),
      JSON.stringify({ tools: null }),
      JSON.stringify({ tools: { 'ego-lite': 'installed' } }),
      JSON.stringify({ tools: { 'ego-lite': true, cue: false } }),
      JSON.stringify({ tools: { 'ego-lite': 'installed', cue: 'invalid-status' } }),
    ];

    for (const body of invalidBodies) {
      fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));
      await expect(client.fetchQuery({ ...options, staleTime: 0 })).rejects.toThrow();
      expect(client.getQueryData(options.queryKey)).toBeUndefined();
    }

    client.clear();
  });
});
