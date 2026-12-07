import { queryOptions } from '@tanstack/react-query';
import type { ProviderResult } from '@/types';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { isProviderResult, queryKeys } from '@/lib/queryRuntime';
import type { MagpieRefreshTarget } from './magpieRefresh';

export interface MagpieSource {
  id: string;
  name: string;
  results: ProviderResult[];
  error?: string;
  identified?: boolean;
  ignored?: boolean;
  clearPrevious?: boolean;
}

export interface MagpieRefreshResponse {
  sourceId: string;
  provider: string;
  user: string;
  result: ProviderResult | null;
}

export class MagpieRefreshRequestError extends Error {
  readonly clearPrevious: boolean;

  constructor(message: string, clearPrevious = false) {
    super(message);
    this.clearPrevious = clearPrevious;
  }
}

export const magpieQuotaOptions = (directory: string | null, manualURL = '', refresh = false) => queryOptions({
  queryKey: queryKeys.scoped('magpie-quotas', directory, manualURL, refresh),
  staleTime: 0,
  retry: false,
  queryFn: async ({ signal }): Promise<{ sources: MagpieSource[]; incomplete?: boolean }> => {
    const response = await runtimeFetch('/api/quota/magpie', { signal, query: { ...(directory ? { directory } : {}), ...(refresh ? { refresh: '1' } : {}) } });
    if (!response.ok) throw new Error('Unable to discover Magpie quota sources');
    const data = await response.json();
    if (!data || !Array.isArray(data.sources) || !data.sources.every((source: MagpieSource) =>
      source && typeof source.id === 'string' && typeof source.name === 'string'
      && Array.isArray(source.results) && source.results.every((result) => isProviderResult(result)
        && result.source === 'magpie' && result.sourceId === source.id && result.providerId.startsWith(`magpie:${source.id}:`)))) {
      throw new Error('Invalid Magpie quota response');
    }
    return data;
  },
});

export async function requestMagpieQuotaRefresh(
  target: MagpieRefreshTarget,
  options: { directory?: string | null; signal?: AbortSignal } = {},
): Promise<MagpieRefreshResponse> {
  const response = await runtimeFetch('/api/quota/magpie/refresh', {
    method: 'POST',
    signal: options.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceId: target.sourceId,
      provider: target.provider,
      ...(target.user ? { user: target.user } : {}),
      ...(options.directory ? { directory: options.directory } : {}),
    }),
  });
  let payload: unknown = null;
  try { payload = await response.json(); } catch { payload = null; }
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  if (!response.ok) {
    throw new MagpieRefreshRequestError(
      typeof body?.error === 'string' && body.error ? body.error : 'Unable to refresh Magpie quota',
      body?.clearPrevious === true,
    );
  }
  if (!body || body.sourceId !== target.sourceId || body.provider !== target.provider) {
    throw new Error('Invalid Magpie refresh response');
  }
  if (body.result !== null) {
    if (!isProviderResult(body.result)
      || body.result.source !== 'magpie'
      || body.result.sourceId !== target.sourceId
      || !body.result.providerId.startsWith(`magpie:${target.sourceId}:`)) {
      throw new Error('Invalid Magpie refresh response');
    }
  }
  return {
    sourceId: target.sourceId,
    provider: target.provider,
    user: typeof body.user === 'string' ? body.user : '',
    result: (body.result ?? null) as ProviderResult | null,
  };
}
