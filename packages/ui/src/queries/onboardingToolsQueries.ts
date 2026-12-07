import { queryOptions, useQuery } from '@tanstack/react-query';

import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeTransportIdentity } from '@/lib/runtime-switch';

export type OnboardingDesktopToolId = 'ego-lite' | 'cue';

export type OnboardingDesktopToolStatus = 'installed' | 'missing' | 'unknown';

export type OnboardingDesktopToolsResponse = {
  tools: Record<OnboardingDesktopToolId, OnboardingDesktopToolStatus>;
};

const ONBOARDING_DESKTOP_TOOLS_PATH = '/api/yuri/onboarding/desktop-tools';

const VALID_TOOL_STATUSES: ReadonlySet<OnboardingDesktopToolStatus> = new Set([
  'installed',
  'missing',
  'unknown',
]);

const isToolStatus = (value: unknown): value is OnboardingDesktopToolStatus =>
  typeof value === 'string' && VALID_TOOL_STATUSES.has(value as OnboardingDesktopToolStatus);

const parseOnboardingDesktopToolsResponse = (payload: unknown): OnboardingDesktopToolsResponse => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Malformed onboarding desktop tools response');
  }
  const tools = (payload as { tools?: unknown }).tools;
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) {
    throw new Error('Malformed onboarding desktop tools response');
  }
  const record = tools as Record<string, unknown>;
  const egoLite = record['ego-lite'];
  const cue = record.cue;
  if (!isToolStatus(egoLite) || !isToolStatus(cue)) {
    throw new Error('Malformed onboarding desktop tools response');
  }
  return {
    tools: {
      'ego-lite': egoLite,
      cue,
    },
  };
};

const fetchOnboardingDesktopTools = async (
  signal?: AbortSignal,
): Promise<OnboardingDesktopToolsResponse> => {
  const response = await runtimeFetch(ONBOARDING_DESKTOP_TOOLS_PATH, { signal });
  if (!response.ok) {
    throw new Error(`Failed to detect desktop tools (${response.status})`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Malformed onboarding desktop tools response');
  }
  return parseOnboardingDesktopToolsResponse(payload);
};

export const onboardingDesktopToolsQueryKey = (transport = getRuntimeTransportIdentity()) =>
  ['yuri', 'onboarding', 'desktop-tools', transport] as const;

export const onboardingDesktopToolsQueryOptions = (transport = getRuntimeTransportIdentity()) =>
  queryOptions({
    queryKey: onboardingDesktopToolsQueryKey(transport),
    queryFn: ({ signal }) => fetchOnboardingDesktopTools(signal),
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

export const useOnboardingDesktopToolsQuery = (enabled = true) =>
  useQuery({
    ...onboardingDesktopToolsQueryOptions(),
    enabled,
  });
