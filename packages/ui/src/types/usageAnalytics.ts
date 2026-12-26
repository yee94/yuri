export type UsageAnalyticsRange = 'today' | '24h' | '7d' | '30d' | '90d' | 'all';
export type UsageAnalyticsGroupBy = 'total' | 'provider' | 'model' | 'project';
export type UsageAnalyticsCurrency = 'USD' | 'CNY';

export interface UsageAnalyticsQueryParams {
  range: UsageAnalyticsRange;
  groupBy: UsageAnalyticsGroupBy;
  provider?: string | null;
  model?: string | null;
  project?: string | null;
  tzOffsetMinutes?: number;
}

export interface UsageAnalyticsSummary {
  costUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  sessions: number;
  turns: number;
  errors: number;
  avgTokensPerTurn: number;
  avgCostPerSession: number;
  activeDays: number;
  currentStreakDays: number;
  longestStreakDays: number;
}

export interface UsageAnalyticsPreviousPeriod {
  hourly?: Array<Pick<UsageAnalyticsSummary, 'costUsd' | 'totalTokens' | 'sessions' | 'turns'>>;
  costUsd: number;
  totalTokens: number;
  sessions: number;
  turns: number;
  costDeltaPct: number | null;
  tokensDeltaPct: number | null;
  sessionsDeltaPct: number | null;
  turnsDeltaPct: number | null;
}

export interface UsageAnalyticsBreakdownCell {
  costUsd: number;
  tokens: number;
  sessions: number;
  turns: number;
}

export interface UsageAnalyticsBucket {
  ts: number;
  label: string;
  totalCostUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sessions: number;
  turns: number;
  breakdown: Record<string, UsageAnalyticsBreakdownCell>;
}

export interface UsageAnalyticsSeriesItem {
  key: string;
  label: string;
}

export interface UsageAnalyticsProviderRow {
  id: string;
  label: string;
  costUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sessions: number;
  turns: number;
  share: number;
}

export interface UsageAnalyticsModelRow {
  id: string;
  label: string;
  providerId: string;
  providerLabel: string;
  costUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sessions: number;
  turns: number;
  share: number;
}

export interface UsageAnalyticsProjectRow {
  dir: string;
  label: string;
  costUsd: number;
  totalTokens: number;
  sessions: number;
  turns: number;
  share: number;
}

export interface UsageAnalyticsHeatmapCell {
  date: string;
  ts: number;
  costUsd: number;
  totalTokens: number;
  turns: number;
  sessions: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface UsageAnalyticsAvailableFilters {
  providers: Array<{ id: string; label: string }>;
  models: Array<{ id: string; label: string; providerId: string; providerLabel: string }>;
  projects: Array<{ dir: string; label: string }>;
}

export interface UsageAnalyticsMeta {
  range: UsageAnalyticsRange;
  groupBy: UsageAnalyticsGroupBy;
  bucketGranularity: 'hour' | 'day' | 'week';
  startTs: number;
  endTs: number;
  sourcesCount: number;
  lastSyncedAt: number | null;
  backfilling: boolean;
  backfillEarliestTs: number | null;
  emptyReason: 'no_opencode_db' | 'filtered_empty' | 'no_usage_in_range' | null;
  generatedAt: number;
}

export interface UsageAnalyticsResponse {
  summary: UsageAnalyticsSummary;
  previousPeriod: UsageAnalyticsPreviousPeriod | null;
  buckets: UsageAnalyticsBucket[];
  series: UsageAnalyticsSeriesItem[];
  providers: UsageAnalyticsProviderRow[];
  models: UsageAnalyticsModelRow[];
  projects: UsageAnalyticsProjectRow[];
  heatmap: UsageAnalyticsHeatmapCell[];
  availableFilters: UsageAnalyticsAvailableFilters;
  meta: UsageAnalyticsMeta;
}
