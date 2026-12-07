import { useSyncExternalStore } from 'react';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryRuntime';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeTransportIdentity, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import type { HostRuntimeEntry, HostRuntimeRegistry } from '@/lib/remote-projects/registry';
import { assertRemoteDirectoryScope } from './remoteDirectoryQueries';

export type RecentRepository = { path: string; branch: string };

const route = '/api/fs/recent-repositories';

async function readRepositories(response: Response): Promise<RecentRepository[]> {
  if (!response.ok) throw new Error(`Repository discovery failed (${response.status})`);
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !('repositories' in data) || !Array.isArray(data.repositories)) {
    throw new Error('Invalid repository discovery response');
  }
  return data.repositories.map((repo: unknown) => {
    if (!repo || typeof repo !== 'object' || !('path' in repo) || typeof repo.path !== 'string' || !repo.path
      || !('branch' in repo) || typeof repo.branch !== 'string') throw new Error('Invalid repository entry');
    return { path: repo.path, branch: repo.branch };
  });
}

const queryPolicy = { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

export function useLocalRecentRepositories(enabled: boolean) {
  const transport = useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeTransportIdentity, getRuntimeTransportIdentity);
  return useQuery({
    ...queryPolicy,
    queryKey: [transport, 'project-picker', 'recent-repositories'],
    enabled,
    queryFn: async ({ signal }) => {
      const repositories = await readRepositories(await runtimeFetch(route, { signal }));
      if (transport !== getRuntimeTransportIdentity()) throw new Error('Repository discovery belongs to an inactive Host');
      return repositories;
    },
  }, queryClient);
}

export function remoteRecentRepositoriesOptions(registry: HostRuntimeRegistry, entry: HostRuntimeEntry) {
  return queryOptions({
    ...queryPolicy,
    queryKey: [...entry.queryScope, 'project-picker', 'recent-repositories'],
    queryFn: async ({ signal }) => {
      const repositories = await readRepositories(await entry.fetch(route, { signal }));
      assertRemoteDirectoryScope(registry, entry);
      return repositories;
    },
  });
}
