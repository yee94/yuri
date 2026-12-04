import { keepPreviousData, queryOptions, useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/queryRuntime';
import { runtimeFetch } from '@/lib/runtime-fetch';
import type {
  UsageAnalyticsQueryParams,
  UsageAnalyticsResponse,
} from '@/types/usageAnalytics';

function buildAnalyticsSearch(params: UsageAnalyticsQueryParams, refresh?: boolean): string {
  const search = new URLSearchParams();
  search.set('range', params.range);
  search.set('groupBy', params.groupBy);
  if (params.provider) search.set('provider', params.provider);
  if (params.model) search.set('model', params.model);
  if (params.project) search.set('project', params.project);
  const tzOffsetMinutes = typeof params.tzOffsetMinutes === 'number'
    ? params.tzOffsetMinutes
    : new Date().getTimezoneOffset();
  search.set('tzOffsetMinutes', String(tzOffsetMinutes));
  if (refresh) search.set('refresh', '1');
  return search.toString();
}

export async function fetchUsageAnalytics(
  params: UsageAnalyticsQueryParams,
  options: { signal?: AbortSignal; refresh?: boolean } = {},
): Promise<UsageAnalyticsResponse> {
  const qs = buildAnalyticsSearch(params, options.refresh);
  const response = await runtimeFetch(`/api/usage/analytics?${qs}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: options.signal,
  });
  if (!response.ok) {
    throw new Error(`Usage analytics request failed (${response.status})`);
  }
  const payload = await response.json() as UsageAnalyticsResponse;
  if (!payload || typeof payload !== 'object' || !payload.summary || !Array.isArray(payload.buckets)) {
    throw new Error('Invalid usage analytics payload');
  }
  return payload;
}

export function usageAnalyticsQueryOptions(params: UsageAnalyticsQueryParams) {
  const normalized = {
    range: params.range,
    groupBy: params.groupBy,
    provider: params.provider ?? null,
    model: params.model ?? null,
    project: params.project ?? null,
  };
  return queryOptions({
    queryKey: queryKeys.usageAnalytics.query(normalized),
    queryFn: ({ signal }) => fetchUsageAnalytics(normalized, { signal }),
    staleTime: 20_000,
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (query.state.data?.meta?.backfilling ? 4_000 : false),
  });
}

export function useUsageAnalyticsQuery(params: UsageAnalyticsQueryParams, enabled = true) {
  return useQuery({
    ...usageAnalyticsQueryOptions(params),
    enabled,
  });
}
