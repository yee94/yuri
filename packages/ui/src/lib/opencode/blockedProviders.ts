/**
 * OpenCode providers that are temporarily disabled or superseded cleanly
 * across client model/provider catalogs.
 */
export const BLOCKED_PROVIDER_IDS = new Set<string>(['opencode']);

export const isBlockedProviderId = (providerId: string | null | undefined): boolean => (
  typeof providerId === 'string' && BLOCKED_PROVIDER_IDS.has(providerId.trim())
);
