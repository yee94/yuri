import { queryOptions } from '@tanstack/react-query';
import { opencodeClient } from '@/lib/opencode/client';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeGeneration, getRuntimeTransportIdentity } from '@/lib/runtime-switch';

export interface ProviderSourceFile {
  scope: 'user' | 'project' | 'custom';
  path: string;
}

export interface ProviderSources {
  auth: { exists: boolean; type?: string };
  user: { exists: boolean; path: string | null };
  project: { exists: boolean; path: string | null };
  custom: { exists: boolean; path: string | null };
  files: ProviderSourceFile[];
  origin: 'config' | 'runtime' | 'builtin';
}

export const providerSourceQueryOptions = (directory = opencodeClient.getDirectory()) => queryOptions({
  queryKey: [getRuntimeTransportIdentity(), getRuntimeGeneration(), 'provider-sources', directory ?? null],
  queryFn: async ({ signal }) => {
    const response = await runtimeFetch('/api/config/providers/sources', { signal, query: directory ? { directory } : undefined });
    if (!response.ok) throw new Error('Unable to read provider sources');
    return await response.json() as Record<string, ProviderSources>;
  },
  staleTime: 30_000,
});
