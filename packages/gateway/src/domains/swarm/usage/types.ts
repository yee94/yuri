import type { AnalyticsOptions } from '../../ops/usage-analytics.ts';
import type { Feature, Identity } from '../contracts.ts';

export type CallStatus = 'pending' | 'settled' | 'failed_unsent' | 'failed_error' | 'unresolved';

export type TokenAccountingMode = 'separate' | 'openai' | 'anthropic' | 'gemini';

export type UsagePurpose = 'chat' | 'summary' | 'memory' | 'matter' | 'automation' | 'plugin' | 'legacy_import' | (string & {});

export interface RawTokenParts {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface NormalizedTokenParts {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface BeginCallInput {
  requestId: string;
  attemptId: string;
  projectId?: string;
  sid?: string;
  turnId?: string;
  provider: string;
  model: string;
  agent?: string;
  purpose?: UsagePurpose;
  executorDeviceId?: string;
  exitDeviceId?: string;
  observedAt?: number;
  currency?: string;
  priceVersion?: string;
}

export interface SettleCallInput {
  requestId: string;
  attemptId: string;
  providerRequestId?: string;
  status: Exclude<CallStatus, 'pending'>;
  exitDeviceId?: string;
  tokens?: RawTokenParts;
  tokenAccounting?: TokenAccountingMode;
  reasoningIncludedInOutput?: boolean;
  cacheReadIncludedInInput?: boolean;
  costMicros?: number;
  costUsd?: number;
  currency?: string;
  priceVersion?: string;
  settledAt?: number;
  errorCode?: string;
}

export interface LocalCallRecord {
  ledgerId: string;
  requestId: string;
  attemptId: string;
  providerRequestId: string | null;
  projectId: string;
  sid: string;
  turnId: string;
  provider: string;
  model: string;
  agent: string;
  purpose: string;
  executorDeviceId: string;
  exitDeviceId: string;
  observedAt: number;
  settledAt: number | null;
  status: CallStatus;
  deduplicatedOf: string | null;
  currency: string;
  priceVersion: string;
  costMicros: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  errorCode: string | null;
}

export interface BucketKeyFields {
  ledgerId: string;
  intervalStartUtc: number;
  intervalEndUtc: number;
  projectId: string;
  provider: string;
  model: string;
  agent: string;
  purpose: string;
  currency: string;
  priceVersion: string;
}

export interface UsageBucketRecord extends BucketKeyFields {
  bucketKey: string;
  revision: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicros: number;
  calls: number;
  errors: number;
  unresolved: number;
  coveredThrough: number;
  updatedAt: number;
}

export interface TurnRecordInput {
  sid: string;
  turnId: string;
  writerEpoch?: number;
  projectId?: string;
  provider: string;
  model: string;
  agent?: string;
  purpose?: UsagePurpose;
  observedAt?: number;
}

export interface TurnRecord {
  sid: string;
  turnId: string;
  ledgerId: string;
  writerEpoch: number;
  projectId: string;
  provider: string;
  model: string;
  agent: string;
  purpose: string;
  observedAt: number;
  intervalStartUtc: number;
  intervalEndUtc: number;
  revision: number;
}

export interface LedgerManifest {
  ledgerId: string;
  deviceId: string;
  instanceId: string;
  coveredThrough: number;
  lastPublishedAt: number;
  revision: number;
  retired: boolean;
  handedOffTo: string | null;
  handedOffFrom: string | null;
  priceVersion: string;
  exchangeRateVersion: string;
}

export interface CoverageCheckpoint {
  ledgerSet: string[];
  coveredThroughByLedger: Record<string, number>;
  missingLedgers: string[];
  staleLedgers: Array<{ ledgerId: string; coveredThrough: number; expectedThrough: number }>;
  complete: boolean;
  accountTimezone: string;
  tzOffsetMinutes: number;
  priceVersion: string;
  exchangeRateVersion: string;
  unresolved: {
    calls: number;
    byLedger: Record<string, number>;
  };
  pendingReconciliation: number;
  vector: Record<string, number>;
}

export interface SummaryQuery {
  startTs?: number;
  endTs?: number;
  provider?: string;
  model?: string;
  projectId?: string;
  purpose?: string;
  ledgerSet?: readonly string[];
  coveredThroughByLedger?: Readonly<Record<string, number>>;
  tzOffsetMinutes?: number;
  accountTimezone?: string;
  priceVersion?: string;
  exchangeRateVersion?: string;
}

export interface UsageTotals {
  costMicros: number;
  costUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  calls: number;
  turns: number;
  sessions: number;
  errors: number;
  unresolved: number;
}

export interface UsageSummaryResult {
  totals: UsageTotals;
  checkpoint: CoverageCheckpoint;
}

export interface ListCallsQuery {
  sid?: string;
  projectId?: string;
  status?: CallStatus;
  limit?: number;
  offset?: number;
}

export interface HandoffBundle {
  version: 1;
  ledgerId: string;
  fromDeviceId: string;
  fromInstanceId: string;
  coveredThrough: number;
  dedupeRequestKeys: string[];
  dedupeProviderRequestIds: string[];
  bucketRevisions: Record<string, number>;
  manifestRevision: number;
  exportedAt: number;
}

export interface LegacyImportOptions {
  sourceId?: string;
  cutoverTs?: number;
  dbPaths?: readonly string[];
  purpose?: UsagePurpose;
}

export interface LegacyRecordInput {
  recordId?: string;
  sid?: string;
  turnId?: string;
  providerRequestId?: string;
  projectId?: string;
  provider: string;
  model: string;
  agent?: string;
  purpose?: UsagePurpose;
  observedAt: number;
  tokens?: RawTokenParts;
  tokenAccounting?: TokenAccountingMode;
  costMicros?: number;
  costUsd?: number;
  currency?: string;
  priceVersion?: string;
  errors?: number;
  /** 仅汇总来源无原始消息 ID 时设为 true，若与其他来源在同时间桶冲突则单列待核对 */
  summaryOnly?: boolean;
}

export interface LegacyMigrationReport {
  sourceId: string;
  importerLedgerId: string;
  cutoverTs: number;
  status: 'completed' | 'already_claimed_by_other' | 'no_sources';
  importedCount: number;
  skippedManagedCount: number;
  skippedDuplicateCount: number;
  skippedAfterCutoverCount: number;
  conflictCount: number;
  bucketCount: number;
}

export interface ReconciliationItem {
  id: string;
  sourceId: string;
  bucketKey: string;
  intervalStartUtc: number;
  intervalEndUtc: number;
  projectId: string;
  provider: string;
  model: string;
  agent: string;
  purpose: string;
  currency: string;
  priceVersion: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicros: number;
  calls: number;
  errors: number;
  reason: string;
  status: 'pending_review' | 'accepted' | 'discarded';
  createdAt: number;
  resolvedAt: number | null;
}

export interface UsageOptions {
  /** 'full'（默认，桌面/Linux Host 持完整账本与明细）或 'light'（手机轻客户端，不落明细，经网络查聚合） */
  mode?: 'full' | 'light';
  /** 账本 ID，默认使用 context.network.self.instanceId */
  ledgerId?: string;
  /** Folio Replica scope 名称，默认 'usage' */
  replicaScope?: string;
  /** 账号统一时区偏移（分钟，同 Date.getTimezoneOffset() 语义，例如 UTC+8 为 -480，UTC+5:30 为 -330） */
  tzOffsetMinutes?: number;
  /** 账号时区标签（如 'Asia/Shanghai' / 'Asia/Kolkata' / 'UTC'） */
  accountTimezone?: string;
  /** 默认定价版本 */
  priceVersion?: string;
  /** 默认汇率版本 */
  exchangeRateVersion?: string;
  /** 自定义汇率表：currency -> USD 乘数（默认 USD=1, CNY=1/7.25） */
  exchangeRates?: Readonly<Record<string, number>>;
  /** 注入已知成员账本 ID（用于离线缺口报告） */
  knownLedgers?: () => readonly string[];
  /** 注入旧 OpenCode SQLite 数据源解析器 */
  resolveLegacySources?: () => string[];
  /** 注入项目 ID → 友好名称/路径映射（供原 UI 展示） */
  resolveProjectLabel?: (projectId: string) => string | undefined;
  /** 注入跨机调用方细粒度授权钩子 */
  authorizeCaller?: (principal: Identity, pathname: string) => boolean | Promise<boolean>;
  /** 注入时钟（测试用） */
  now?: () => number;
}

export interface SwarmAnalyticsMetaExtension {
  checkpoint: CoverageCheckpoint;
  mode: 'full' | 'light';
  ledgerId: string;
  sourceKind: 'swarm_managed';
  remoteServedBy?: string;
}

export interface SwarmUsageAnalyticsResponse {
  summary: {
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
  };
  previousPeriod: {
    hourly?: Array<{ costUsd: number; totalTokens: number; sessions: number; turns: number }>;
    costUsd: number;
    totalTokens: number;
    sessions: number;
    turns: number;
    costDeltaPct: number | null;
    tokensDeltaPct: number | null;
    sessionsDeltaPct: number | null;
    turnsDeltaPct: number | null;
  } | null;
  buckets: Array<{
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
    breakdown: Record<string, { costUsd: number; tokens: number; turns: number; sessions: number }>;
  }>;
  series: Array<{ key: string; label: string }>;
  providers: Array<{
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
  }>;
  models: Array<{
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
  }>;
  projects: Array<{
    dir: string;
    label: string;
    costUsd: number;
    totalTokens: number;
    sessions: number;
    turns: number;
    share: number;
  }>;
  heatmap: Array<{
    date: string;
    ts: number;
    costUsd: number;
    totalTokens: number;
    turns: number;
    sessions: number;
    level: number;
  }>;
  availableFilters: {
    providers: Array<{ id: string; label: string }>;
    models: Array<{ id: string; label: string; providerId: string; providerLabel: string }>;
    projects: Array<{ dir: string; label: string }>;
  };
  meta: {
    range: string;
    groupBy: string;
    bucketGranularity: string;
    startTs: number;
    endTs: number;
    sourcesCount: number;
    lastSyncedAt: number | null;
    backfilling: boolean;
    backfillEarliestTs: number | null;
    emptyReason: string | null;
    generatedAt: number;
    swarm: SwarmAnalyticsMetaExtension;
  };
}

export interface SwarmUsageFeature extends Feature {
  readonly ledgerId: string;
  readonly mode: 'full' | 'light';
  beginCall(input: BeginCallInput): Promise<LocalCallRecord>;
  settleCall(input: SettleCallInput): Promise<{ record: LocalCallRecord; deduplicated: boolean; bucket: UsageBucketRecord | null }>;
  recordTurn(input: TurnRecordInput): Promise<TurnRecord>;
  listCalls(query?: ListCallsQuery): Promise<LocalCallRecord[]>;
  getSummary(query?: SummaryQuery): Promise<UsageSummaryResult>;
  getCheckpoint(query?: SummaryQuery): Promise<CoverageCheckpoint>;
  getAnalytics(input?: AnalyticsOptions & { ledgerSet?: readonly string[]; coveredThroughByLedger?: Readonly<Record<string, number>> }): Promise<SwarmUsageAnalyticsResponse>;
  isManagedMessage(msg: { msgId?: string; sessionId?: string; providerRequestId?: string }): boolean;
  isLegacyMigrationComplete(dbPaths?: readonly string[]): boolean;
  syncFromReplica(): number;
  exportHandoff(): Promise<HandoffBundle>;
  acceptHandoff(bundle: HandoffBundle): Promise<LedgerManifest>;
  migrateLegacyOpenCode(options?: LegacyImportOptions): Promise<LegacyMigrationReport>;
  migrateLegacyRecords(sourceId: string, records: readonly LegacyRecordInput[], options?: { cutoverTs?: number }): Promise<LegacyMigrationReport>;
  listReconciliation(): ReconciliationItem[];
  resolveReconciliation(id: string, decision: 'accept' | 'discard'): Promise<ReconciliationItem>;
}
