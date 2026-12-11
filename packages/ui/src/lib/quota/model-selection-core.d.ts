export function sanitizeUsageSelectedModels(value: unknown): Record<string, string[]> | undefined;

export function defaultUsageSelectedModels(
  selected: Record<string, string[]>,
  provider: string,
  defaults: readonly string[],
): { usageSelectedModels: Record<string, string[]> } | null;

export function toggleUsageSelectedModel(
  selected: Record<string, string[]>,
  provider: string,
  model: string,
  enabled: boolean,
): { usageSelectedModels: Record<string, string[]> };
