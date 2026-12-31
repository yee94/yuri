import type { SqliteDb } from '../../../core/sqlite.ts';
import type { CatalogFeature, CatalogSourceEvent, LegacyMigrationEntry } from '../catalog/types.ts';
import type { NativeImportPreview, SwarmConfigFeature } from '../config/types.ts';
import type { Feature, Identity } from '../contracts.ts';
import type { LegacyImportOptions, LegacyMigrationReport, LegacyRecordInput, SwarmUsageFeature } from '../usage/types.ts';
import type { MigrationRuntimeGate, MigrationRuntimeGateSnapshot } from './runtime-gate.ts';

export type MigrationStep =
  | 'inventory'
  | 'enroll'
  | 'baseline'
  | 'import'
  | 'cutover'
  | 'retire';

export const MIGRATION_STEPS: readonly MigrationStep[] = [
  'inventory',
  'enroll',
  'baseline',
  'import',
  'cutover',
  'retire',
] as const;

export type MigrationStepStatus =
  | 'not_started'
  | 'in_progress'
  | 'partial'
  | 'completed'
  | 'blocked'
  | 'failed';

export type InventoryScope =
  | 'instances'
  | 'tenants'
  | 'sshHosts'
  | 'pairings'
  | 'projects'
  | 'sessions'
  | 'pendingTasks'
  | 'pendingCommands';

export const ALL_INVENTORY_SCOPES: readonly InventoryScope[] = [
  'instances',
  'tenants',
  'sshHosts',
  'pairings',
  'projects',
  'sessions',
  'pendingTasks',
  'pendingCommands',
] as const;

export interface LegacyInstanceInfo {
  readonly instanceId: string;
  readonly hostId?: string;
  readonly kind?: string;
  readonly version?: string;
  readonly deviceId?: string;
  readonly label?: string;
}

export interface LegacyTenantInfo {
  readonly runtimeId: string;
  readonly kind?: string;
  readonly directoryCount?: number;
}

export interface LegacySshHostInfo {
  readonly hostId: string;
  readonly label?: string;
  readonly instanceId?: string;
}

export interface LegacyPairingInfo {
  readonly pairingId?: string;
  readonly clientId?: string;
  readonly label?: string;
  readonly deviceName?: string;
  readonly usesRelay?: boolean;
  readonly active?: boolean;
  readonly authMethod?: string;
}

export interface LegacyProjectInfo {
  readonly legacyHubId: string;
  readonly legacyHostId: string;
  readonly legacyProjectId: string;
  readonly name?: string;
  readonly localDirectory?: string;
  readonly nativeWorkspaceId?: string;
  readonly runtimeId?: string;
  readonly gatewayId?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
}

export interface LegacySessionInfo {
  readonly legacyHubId: string;
  readonly legacyHostId: string;
  readonly legacySessionId: string;
  readonly projectId?: string;
  readonly nativeWorkspaceId?: string;
  readonly nativeSessionId?: string;
  readonly localDirectory?: string;
  readonly runtimeId?: string;
  readonly gatewayId?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly title?: string;
  readonly parentNativeSessionId?: string;
  readonly archivedAt?: number;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly activityUpdatedAt?: number;
  readonly pinnedAt?: number;
  readonly readWatermark?: number;
  readonly manualUnread?: boolean;
  readonly contentRevision?: number;
}

export interface LegacyPendingTaskInfo {
  readonly taskId: string;
  readonly runId?: string;
  readonly kind?: string;
  readonly state: 'pending' | 'running' | 'needs_review' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  readonly projectId?: string;
  readonly sid?: string;
}

export interface LegacyPendingCommandInfo {
  readonly sid: string;
  readonly commandId: string;
  readonly status: 'pending' | 'accepted' | 'completed' | 'rejected' | 'unknown';
  readonly writerEpoch?: number;
  readonly nativeInputId?: string;
}

export interface LegacyInventorySource {
  readonly runtimeVersion?: string;
  readonly listInstances?: () => Promise<readonly LegacyInstanceInfo[]> | readonly LegacyInstanceInfo[];
  readonly listTenants?: () => Promise<readonly LegacyTenantInfo[]> | readonly LegacyTenantInfo[];
  readonly listSshHosts?: () => Promise<readonly LegacySshHostInfo[]> | readonly LegacySshHostInfo[];
  readonly listPairings?: () => Promise<readonly LegacyPairingInfo[]> | readonly LegacyPairingInfo[];
  readonly listProjects?: () => Promise<readonly LegacyProjectInfo[]> | readonly LegacyProjectInfo[];
  readonly listSessions?: () => Promise<readonly LegacySessionInfo[]> | readonly LegacySessionInfo[];
  readonly listPendingTasks?: () => Promise<readonly LegacyPendingTaskInfo[]> | readonly LegacyPendingTaskInfo[];
  readonly listPendingCommands?: () => Promise<readonly LegacyPendingCommandInfo[]> | readonly LegacyPendingCommandInfo[];
}

export interface InventorySourceFailure {
  readonly scope: InventoryScope;
  readonly reason: string;
  readonly failedAt: number;
}

export interface InventorySnapshot {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly runtimeVersion: string;
  readonly digest: string;
  readonly countsByScope: Record<InventoryScope, number>;
  readonly failedSources: readonly InventorySourceFailure[];
  readonly complete: boolean;
  readonly capturedAt: number;
}

export interface MigrationProgressRecord {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly step: MigrationStep;
  readonly status: MigrationStepStatus;
  readonly cursor: string | null;
  readonly generation: number;
  readonly digest?: string;
  readonly summary?: Record<string, unknown>;
  readonly error?: string;
  readonly updatedAt: number;
}

export interface MigrationStatusSnapshot {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly generation: number;
  readonly steps: Record<MigrationStep, MigrationProgressRecord>;
  readonly inventory: InventorySnapshot | null;
  readonly cutoverStates: readonly ServiceCutoverState[];
  readonly retiredAuthCount: number;
  readonly runtimeGate?: MigrationRuntimeGateSnapshot;
  readonly dataRetention: {
    readonly legacyDataDeleted: false;
    readonly secretsDeleted: false;
  };
}

export type MigrationMappingStatus = 'verified' | 'frozen' | 'unverified_readonly' | 'excluded';

export interface InstanceBindingCandidate {
  readonly legacyHubId: string;
  readonly legacyHostId: string;
  readonly legacyResourceId: string;
  readonly resourceKind: 'project' | 'session';
  readonly gatewayId?: string;
  readonly deviceId?: string;
  readonly runtimeId?: string;
  readonly localDirectory?: string;
}

export interface InstanceBindingVerification {
  readonly verified: boolean;
  readonly deviceId?: string;
  readonly gatewayId?: string;
  readonly runtimeId?: string;
  readonly deviceName?: string;
  readonly reason?: string;
}

export interface MigrationMappingRecord {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly legacyHubId: string;
  readonly legacyHostId: string;
  readonly legacyResourceId: string;
  readonly resourceKind: 'project' | 'session';
  readonly status: MigrationMappingStatus;
  readonly verifiedDeviceId?: string;
  readonly verifiedGatewayId?: string;
  readonly verifiedRuntimeId?: string;
  readonly targetResourceId?: string;
  readonly workspaceRef?: string;
  readonly inheritedGrants: false;
  readonly reason?: string;
  readonly generation: number;
  readonly updatedAt: number;
}

export interface EnrollMigrationInput {
  readonly sourceInstance?: string;
  readonly entries?: readonly LegacyMigrationEntry[];
  readonly retryFrozen?: boolean;
}

export interface EnrollMigrationReport {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly generation: number;
  readonly verifiedCount: number;
  readonly deduplicatedCount: number;
  readonly frozenCount: number;
  readonly rejectedCount: number;
  readonly catalogMigrated?: number;
  readonly mappings: readonly MigrationMappingRecord[];
  readonly completedAt: number;
}

export interface MigrationCatalogPort {
  readonly handle: CatalogFeature['handle'];
  readonly syncFromLocal?: CatalogFeature['syncFromLocal'];
  readonly ingestSourceEvent?: CatalogFeature['ingestSourceEvent'];
  readonly reconcilePendingReceipts?: CatalogFeature['reconcilePendingReceipts'];
}

export interface BaselineCutpoint {
  readonly eventSeq: number;
  readonly capturedAt: number;
}

export interface LegacyBaselineSessionItem {
  readonly nativeSessionId: string;
  readonly sid?: string;
  readonly nativeWorkspaceId?: string;
  readonly title?: string;
  readonly archivedAt?: number;
  readonly activityUpdatedAt?: number;
  readonly sortOrder?: number;
  readonly readWatermark?: number;
  readonly manualUnread?: boolean;
  readonly contentRevision?: number;
}

export interface LegacyBaselinePageSource {
  readonly captureCutpoint?: () => Promise<BaselineCutpoint> | BaselineCutpoint;
  readonly catchUpEvents?: (afterSeq: number) => Promise<readonly CatalogSourceEvent[]> | readonly CatalogSourceEvent[];
  readonly listPage: (input: {
    readonly sourceInstance: string;
    readonly cursor: string | null;
    readonly limit: number;
  }) => Promise<{
    readonly items: readonly LegacyBaselineSessionItem[];
    readonly nextCursor: string | null;
    readonly truncated?: boolean;
  }>;
}

export interface BaselineMismatch {
  readonly nativeSessionId: string;
  readonly sid?: string;
  readonly field: 'missing_in_catalog' | 'archivedAt' | 'order' | 'readWatermark' | 'manualUnread' | 'contentRevision' | 'title';
  readonly legacyValue: unknown;
  readonly catalogValue: unknown;
}

export interface BaselineMissingPage {
  readonly cursor: string | null;
  readonly pageIndex: number;
  readonly reason: string;
  readonly failedAt: number;
}

export interface RunBaselineInput {
  readonly sourceInstance?: string;
  readonly pageLimit?: number;
  readonly maxPages?: number;
  readonly resume?: boolean;
  readonly resetCursor?: boolean;
  readonly directories?: readonly string[];
}

export interface BaselineReport {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly generation: number;
  readonly primaryCommandWriter: 'legacy' | 'swarm';
  readonly cutpoint: BaselineCutpoint | null;
  readonly caughtUpEvents: number;
  readonly pagesVerified: number;
  readonly itemsVerified: number;
  readonly nextCursor: string | null;
  readonly complete: boolean;
  readonly missingPages: readonly BaselineMissingPage[];
  readonly incompletePartitions: readonly string[];
  readonly mismatches: readonly BaselineMismatch[];
  readonly copiedContentCount: number;
  readonly updatedAt: number;
}

export type ChecklistCategory =
  | 'session_content'
  | 'project_content'
  | 'config_item'
  | 'knowledge_source'
  | 'usage_source';

export interface ChecklistSelectionInput {
  readonly itemId: string;
  readonly category: ChecklistCategory;
  readonly selected: boolean;
  readonly excluded?: boolean;
  readonly reason?: string;
}

export interface ChecklistItemRecord {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly itemId: string;
  readonly category: ChecklistCategory;
  readonly selected: boolean;
  readonly excluded: boolean;
  readonly reason?: string;
  readonly status: 'pending' | 'applied' | 'excluded' | 'failed';
  readonly bytesCopied?: number;
  readonly updatedAt: number;
}

export interface UpdateChecklistInput {
  readonly sourceInstance?: string;
  readonly selections: readonly ChecklistSelectionInput[];
  readonly applySelectedContent?: boolean;
}

export interface UpdateChecklistReport {
  readonly checklist: readonly ChecklistItemRecord[];
  readonly appliedCount: number;
  readonly failedCount: number;
}

export interface MigrationConfigPort {
  readonly previewNativeImport: SwarmConfigFeature['previewNativeImport'];
  readonly applyNativeImport: SwarmConfigFeature['applyNativeImport'];
  readonly getStatus?: SwarmConfigFeature['getStatus'];
  readonly listConflicts?: SwarmConfigFeature['listConflicts'];
}

export interface MigrationUsagePort {
  readonly migrateLegacyOpenCode: SwarmUsageFeature['migrateLegacyOpenCode'];
  readonly migrateLegacyRecords: SwarmUsageFeature['migrateLegacyRecords'];
  readonly isLegacyMigrationComplete?: SwarmUsageFeature['isLegacyMigrationComplete'];
  readonly listReconciliation?: SwarmUsageFeature['listReconciliation'];
  readonly getCheckpoint?: SwarmUsageFeature['getCheckpoint'];
}

export interface MigrationAutomationPort {
  readonly handle: Feature['handle'];
}

export type MigrationImportCategory = 'config' | 'knowledge' | 'usage';

export interface KnowledgeImportItem {
  readonly id: string;
  readonly scope?: string;
  readonly kind?: string;
  readonly body?: string;
  readonly revision?: number;
  readonly metadata?: Record<string, unknown>;
}

export interface KnowledgeImportRequest {
  readonly operationId: string;
  readonly sourceId: string;
  readonly watermark?: Record<string, unknown>;
  readonly forgottenIds: readonly string[];
  readonly items?: readonly KnowledgeImportItem[];
  readonly payload?: Record<string, unknown>;
  readonly signal: AbortSignal;
}

export interface KnowledgeImportResult {
  readonly importedCount: number;
  readonly skippedForgottenCount: number;
  readonly conflictCount: number;
}

export interface MigrationImportPreview {
  readonly readonly: true;
  readonly config: NativeImportPreview | null;
  readonly usagePendingReconciliation: number;
  readonly usageLegacyComplete: boolean;
  readonly recordedForgottenBarriers: number;
}

export interface RunImportInput {
  readonly category: MigrationImportCategory;
  readonly operationId: string;
  readonly sourceInstance?: string;
  readonly sourceId?: string;
  readonly directory?: string | null;
  readonly itemIds?: readonly string[];
  readonly watermark?: Record<string, unknown>;
  readonly forgottenIds?: readonly string[];
  readonly knowledgeItems?: readonly KnowledgeImportItem[];
  readonly knowledgePayload?: Record<string, unknown>;
  readonly cutoverTs?: number;
  readonly usageRecords?: readonly LegacyRecordInput[];
  readonly usageOpenCodeOptions?: LegacyImportOptions;
}

export interface MigrationImportReport {
  readonly ok: boolean;
  readonly category: MigrationImportCategory;
  readonly operationId: string;
  readonly sourceId: string;
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly deduplicated: boolean;
  readonly watermark?: Record<string, unknown>;
  readonly skippedForgottenCount?: number;
  readonly importedCount?: number;
  readonly conflictCount?: number;
  readonly usageReport?: LegacyMigrationReport;
  readonly error?: string;
  readonly updatedAt: number;
}

export interface CancelImportResult {
  readonly operationId: string;
  readonly cancelled: boolean;
  readonly status: 'cancelled' | 'completed' | 'not_found';
}

export type SwarmCutoverService =
  | 'catalog'
  | 'session'
  | 'config'
  | 'provider'
  | 'automation'
  | 'usage'
  | 'desktop';

export const ALL_CUTOVER_SERVICES: readonly SwarmCutoverService[] = [
  'catalog',
  'session',
  'config',
  'provider',
  'automation',
  'usage',
  'desktop',
] as const;

export type MigrationEntryMode = 'official' | 'self_hosted' | 'unknown';

export interface MigrationPendingGuard {
  readonly inspectLegacyCommands?: () => Promise<readonly LegacyPendingCommandInfo[]> | readonly LegacyPendingCommandInfo[];
  readonly inspectPendingTasks?: () => Promise<readonly LegacyPendingTaskInfo[]> | readonly LegacyPendingTaskInfo[];
}

export interface ServiceHookContext {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly owner: Identity;
  readonly entryMode: MigrationEntryMode;
}

export interface ServiceCutoverHooks {
  readonly switchReadPath?: (
    service: SwarmCutoverService,
    target: 'legacy' | 'swarm',
    ctx: ServiceHookContext,
  ) => Promise<void> | void;
  readonly freezeLegacyIngress?: (
    service: SwarmCutoverService,
    ctx: ServiceHookContext,
  ) => Promise<void> | void;
  readonly restoreLegacyIngress?: (
    service: SwarmCutoverService,
    ctx: ServiceHookContext,
  ) => Promise<void> | void;
  readonly activateSwarmIngress?: (
    service: SwarmCutoverService,
    generation: number,
    ctx: ServiceHookContext,
  ) => Promise<void> | void;
  readonly rollbackSwarmIngress?: (
    service: SwarmCutoverService,
    generation: number,
    ctx: ServiceHookContext,
  ) => Promise<void> | void;
  readonly verifySwarmEntry?: (
    entryMode: MigrationEntryMode,
    ctx: ServiceHookContext,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string }> | { readonly ok: boolean; readonly reason?: string };
}

export interface RollbackServiceInput {
  readonly service: SwarmCutoverService;
  readonly ownerConfirmed: boolean;
  readonly caller: Identity;
  readonly expectedGeneration?: number;
  readonly sourceInstance?: string;
}

export interface RollbackServiceResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly state: ServiceCutoverState;
}

export interface ServiceCutoverState {
  readonly spaceId: string;
  readonly service: SwarmCutoverService;
  readonly readPath: 'legacy' | 'swarm';
  readonly writePath: 'legacy' | 'frozen' | 'swarm';
  readonly confirmedGeneration: number;
  readonly entryMode: MigrationEntryMode;
  readonly frozenAt?: number;
  readonly activatedAt?: number;
  readonly ownerDeviceId?: string;
  readonly ownerInstanceId?: string;
  readonly lastError?: string;
  readonly updatedAt: number;
}

export interface PreflightBlocker {
  readonly code: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

export interface PreflightReport {
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly service?: SwarmCutoverService;
  readonly ready: boolean;
  readonly blockers: readonly PreflightBlocker[];
  readonly warnings: readonly PreflightBlocker[];
  readonly counts: {
    readonly migratedMappings: number;
    readonly verifiedMappings: number;
    readonly frozenMappings: number;
    readonly baselineItemsVerified: number;
    readonly baselineMismatches: number;
    readonly configConflicts: number;
    readonly usagePendingReconciliation: number;
  };
  readonly unmapped: readonly {
    readonly legacyHubId: string;
    readonly legacyHostId: string;
    readonly legacyResourceId: string;
    readonly resourceKind: 'project' | 'session';
    readonly status: MigrationMappingStatus;
    readonly reason?: string;
  }[];
  readonly pendingCommands: readonly LegacyPendingCommandInfo[];
  readonly pendingTasks: readonly LegacyPendingTaskInfo[];
  readonly checkedAt: number;
}

export interface CutoverServiceInput {
  readonly service: SwarmCutoverService;
  readonly phase?: 'read' | 'write' | 'both';
  readonly ownerConfirmed: boolean;
  readonly caller: Identity;
  readonly expectedGeneration?: number;
  readonly entryMode?: MigrationEntryMode;
  readonly sourceInstance?: string;
}

export interface CutoverServiceResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly state: ServiceCutoverState;
  readonly preflight?: PreflightReport;
}

export interface GenerationCheckResult {
  readonly ok: boolean;
  readonly code?: 'stale_generation' | 'not_activated';
  readonly currentGeneration: number;
  readonly writePath: 'legacy' | 'frozen' | 'swarm';
}

export interface LegacyNetworkControl {
  readonly listLegacyPairings?: () => Promise<readonly LegacyPairingInfo[]> | readonly LegacyPairingInfo[];
  readonly cancelPendingPairings?: () => Promise<{ readonly cancelledIds: readonly string[] }>;
  readonly revokeLegacyClients?: (
    targetClientIds?: readonly string[],
  ) => Promise<{ readonly revokedIds: readonly string[] }>;
  readonly disableLegacyRelay?: () => Promise<{ readonly disabled: boolean; readonly preservePush?: boolean }>;
  readonly disableManualHostSwitch?: () => Promise<{ readonly disabled: boolean }>;
  readonly markLegacyNetworkRetired?: () => Promise<void> | void;
}

export interface UnupgradedDeviceNotice {
  readonly id: string;
  readonly label?: string;
  readonly status: 'upgrade_required';
  readonly authorized: false;
  readonly reason: string;
}

export interface RetireLegacyNetworkInput {
  readonly ownerConfirmed: boolean;
  readonly caller: Identity;
  readonly sourceInstance?: string;
  readonly entryModes?: readonly MigrationEntryMode[];
  readonly targetClientIds?: readonly string[];
  readonly requireManualHostSwitch?: boolean;
}

export interface RetireLegacyNetworkResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly cancelledPairingIds: readonly string[];
  readonly revokedClientIds: readonly string[];
  readonly legacyRelayDisabled: boolean;
  readonly manualHostSwitchDisabled: boolean;
  readonly preservePush: boolean;
  readonly preserveBackups: boolean;
  readonly verifiedEntryModes: readonly MigrationEntryMode[];
  readonly unupgradedDevices: readonly UnupgradedDeviceNotice[];
  readonly dataRetention: {
    readonly legacyDataDeleted: false;
    readonly secretsDeleted: false;
  };
  readonly retiredAt: number;
}

export interface VerifyLegacyAuthInput {
  readonly legacyId?: string;
  readonly clientId?: string;
  readonly pairingId?: string;
  readonly deviceId?: string;
}

export interface VerifyLegacyAuthResult {
  readonly allowed: boolean;
  readonly code?: 'revoked_legacy_auth_blocked' | 'upgrade_required' | 'legacy_network_retired';
  readonly reason?: string;
}

export interface MigrationAuditExport {
  readonly version: 1;
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly generation: number;
  readonly steps: Record<MigrationStep, MigrationProgressRecord>;
  readonly inventorySummary: {
    readonly runtimeVersion: string;
    readonly digest: string;
    readonly countsByScope: Record<InventoryScope, number>;
    readonly complete: boolean;
  } | null;
  readonly mappingsSummary: {
    readonly total: number;
    readonly verified: number;
    readonly frozen: number;
  };
  readonly cutoverStates: readonly ServiceCutoverState[];
  readonly checklist: readonly ChecklistItemRecord[];
  readonly retiredAuthCount: number;
  readonly dataRetention: {
    readonly legacyDataDeleted: false;
    readonly secretsDeleted: false;
  };
  readonly exportedAt: number;
}

export interface RunInventoryInput {
  readonly scopes?: readonly InventoryScope[];
  readonly sourceInstance?: string;
}

export interface MigrationAccountsPort {
  readonly status: () => Promise<{
    readonly available: boolean;
    readonly connected: boolean;
    readonly self?: Identity;
    readonly reason?: string;
    readonly devices: readonly {
      readonly deviceId: string;
      readonly name?: string;
      readonly online?: boolean;
      readonly pending?: boolean;
      readonly services?: readonly string[];
    }[];
  }>;
}

export interface MigrationOptions {
  readonly sourceInstance?: string;
  readonly gatewayId?: string;
  readonly deviceName?: string;
  readonly runtimeVersion?: string;
  readonly db?: SqliteDb;
  readonly now?: () => number;
  readonly catalog?: MigrationCatalogPort;
  readonly config?: MigrationConfigPort;
  readonly usage?: MigrationUsagePort;
  readonly automation?: MigrationAutomationPort;
  readonly accounts?: MigrationAccountsPort;
  readonly selfHostedDirectoryUrl?: string;
  readonly importKnowledge?: (request: KnowledgeImportRequest) => Promise<KnowledgeImportResult>;
  readonly inventorySource?: LegacyInventorySource;
  readonly legacyPages?: LegacyBaselinePageSource;
  readonly pendingGuard?: MigrationPendingGuard;
  readonly serviceHooks?: ServiceCutoverHooks;
  readonly legacyNetworkControl?: LegacyNetworkControl;
  readonly runtimeGate?: MigrationRuntimeGate;
  readonly replicateSelectedContent?: (
    item: ChecklistItemRecord,
  ) => Promise<{ readonly copied: boolean; readonly bytes?: number; readonly reason?: string }>;
  readonly verifyInstanceBinding?: (
    candidate: InstanceBindingCandidate,
  ) => Promise<InstanceBindingVerification> | InstanceBindingVerification;
  readonly listVerifiedDevices?: () => Promise<
    readonly { readonly deviceId: string; readonly name?: string; readonly instanceId?: string; readonly online?: boolean; readonly pending?: boolean }[]
  >;
}

export interface MigrationFeature extends Feature {
  readonly spaceId: string;
  readonly sourceInstance: string;
  ready(): Promise<void>;
  getStatus(sourceInstance?: string): Promise<MigrationStatusSnapshot>;
  runInventory(input?: RunInventoryInput): Promise<InventorySnapshot>;
  runEnroll(input?: EnrollMigrationInput): Promise<EnrollMigrationReport>;
  listMappings(filter?: { readonly status?: MigrationMappingStatus; readonly sourceInstance?: string }): Promise<readonly MigrationMappingRecord[]>;
  runBaseline(input?: RunBaselineInput): Promise<BaselineReport>;
  getChecklist(sourceInstance?: string): Promise<readonly ChecklistItemRecord[]>;
  updateChecklist(input: UpdateChecklistInput): Promise<UpdateChecklistReport>;
  previewImport(directory?: string | null): Promise<MigrationImportPreview>;
  runImport(input: RunImportInput): Promise<MigrationImportReport>;
  cancelImport(operationId: string): Promise<CancelImportResult>;
  runPreflight(input?: { readonly service?: SwarmCutoverService; readonly sourceInstance?: string }): Promise<PreflightReport>;
  cutoverService(input: CutoverServiceInput): Promise<CutoverServiceResult>;
  rollbackService(input: RollbackServiceInput): Promise<RollbackServiceResult>;
  assertGenerationActive(service: SwarmCutoverService, generation: number): Promise<GenerationCheckResult>;
  retireLegacyNetwork(input: RetireLegacyNetworkInput): Promise<RetireLegacyNetworkResult>;
  verifyLegacyAuth(input: VerifyLegacyAuthInput): Promise<VerifyLegacyAuthResult>;
  exportAudit(sourceInstance?: string): Promise<MigrationAuditExport>;
  close(): Promise<void>;
}
