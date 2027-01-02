import type { CanonicalEventBusService } from '../../../core/event-bus.ts';
import type { SqliteDb } from '../../../core/sqlite.ts';
import type { AgentHostAccess } from '../../remote-hosts/fleet-types.ts';
import type { Caller, Feature, Identity, Offer } from '../contracts.ts';
import type { SyncSummary } from '../replica/types.ts';

export const SWARM_CATALOG_PROTOCOL_VERSION = 1;

export type CatalogOperation =
  | 'catalog.read'
  | 'catalog.write'
  | 'session.read'
  | 'session.replicate'
  | 'session.write'
  | 'session.approve'
  | 'session.takeover'
  | 'workspace.search'
  | 'workspace.read'
  | 'workspace.delegate'
  | 'workspace.full'
  | 'policy.admin';

export const ALL_CATALOG_OPERATIONS: readonly CatalogOperation[] = [
  'catalog.read',
  'catalog.write',
  'session.read',
  'session.replicate',
  'session.write',
  'session.approve',
  'session.takeover',
  'workspace.search',
  'workspace.read',
  'workspace.delegate',
  'workspace.full',
  'policy.admin',
] as const;

export const DEFAULT_PEER_OPERATIONS: readonly CatalogOperation[] = [
  'catalog.read',
  'catalog.write',
  'session.read',
  'session.replicate',
  'session.write',
  'session.approve',
  'workspace.search',
  'workspace.read',
  // The receiving host must independently allow full access. Explicit grants replace this list.
  'workspace.full',
] as const;

export interface DelegationHop {
  readonly deviceId: string;
  readonly instanceId?: string;
  readonly operations: readonly CatalogOperation[];
  readonly membershipEpoch?: number;
  readonly policyRevision?: number;
  readonly expiresAt?: number;
}

export interface PolicyCheckInput {
  readonly caller: Identity;
  readonly spaceId: string;
  readonly operation: CatalogOperation;
  readonly resource?: {
    readonly projectId?: string;
    readonly locationId?: string;
    readonly sid?: string;
  };
  readonly fleetAccess: AgentHostAccess;
  readonly delegationChain?: readonly DelegationHop[];
}

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface InstanceRef {
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly runtimeId: string;
}

export interface CatalogProjectRow {
  readonly projectId: string;
  readonly spaceId: string;
  readonly name: string;
  readonly iconRef?: string;
  readonly color?: string;
  readonly locationIds: readonly string[];
  readonly locations: readonly CatalogLocationRow[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt: number;
  readonly revision: number;
  readonly anchor: string;
}

export interface CatalogLocationRow {
  readonly locationId: string;
  readonly spaceId: string;
  readonly projectId: string;
  readonly instance: InstanceRef;
  readonly sourceDeviceName?: string;
  readonly workspaceRef: string;
  readonly checkoutRef?: string;
  readonly label?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CatalogSessionRow {
  readonly sid: string;
  readonly spaceId: string;
  readonly projectId: string;
  readonly locationId: string;
  readonly parentSid?: string;
  readonly forkSourceSid?: string;
  readonly title: string;
  readonly sourceDeviceName?: string;
  readonly writer: InstanceRef & { readonly epoch: number };
  readonly contentRevision: number;
  readonly lastSettledTurn?: string;
  readonly activityUpdatedAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt: number;
  readonly pinnedAt?: number;
  readonly sortPosition?: number;
  readonly taskArchivedAt?: number;
  readonly projectArchivedAt?: number;
  readonly readWatermark: number;
  readonly manualUnread: boolean;
  readonly hasReplica: boolean;
  readonly replicaRefs: readonly string[];
  readonly partitionScope: string;
  readonly readOnly?: boolean;
  readonly anchor: string;
}

export interface SourceMapRecord {
  readonly spaceId: string;
  readonly sid: string;
  readonly gatewayId: string;
  readonly runtimeId: string;
  readonly nativeWorkspaceId: string;
  readonly nativeSessionId: string;
  readonly localDirectory: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type CommandKind =
  | 'selection'
  | 'prompt'
  | 'steer'
  | 'queue'
  | 'cancel'
  | 'approval'
  | 'question'
  | 'create';

export type CommandReceiptStatus = 'pending' | 'accepted' | 'completed' | 'rejected' | 'unknown';

export type CommandAdmitStatus = 'admitted' | 'duplicate' | 'conflict' | 'pending' | 'rejected';

export interface CommandReceiptRecord {
  readonly spaceId: string;
  readonly scopeKind: 'session' | 'project';
  readonly resourceId: string;
  readonly commandId: string;
  readonly target: InstanceRef;
  readonly requestDigest: string;
  readonly nativeInputId: string;
  readonly writerEpoch: number;
  readonly kind: CommandKind;
  readonly pendingId?: string;
  readonly status: CommandReceiptStatus;
  readonly result?: Record<string, unknown>;
  readonly errorCode?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SessionLiveState {
  readonly nextPrompt?: string;
  readonly children?: readonly SessionChild[];
  readonly shells?: readonly Record<string, unknown>[];
  readonly selection?: { agent?: string; model?: { providerID: string; id: string; variant?: string } };
  readonly status: 'idle' | 'running' | 'waiting_input' | 'waiting_approval' | 'queued' | 'error' | 'unknown';
  readonly pendingPermissions?: readonly Record<string, unknown>[];
  readonly pendingQuestions?: readonly Record<string, unknown>[];
  readonly queueDepth?: number;
  readonly inbox?: readonly Record<string, unknown>[];
  readonly updatedAt: number;
}

export type SessionChild = { nativeId: string; sid: string; title: string; epoch: number; running?: boolean };

export interface SourceSessionEvent {
  readonly seq: number;
  readonly type: string;
  readonly timestamp: number;
  readonly writerEpoch?: number;
  readonly properties?: Record<string, unknown>;
}

export interface CatalogSourceEvent {
  readonly seq?: number;
  readonly type: string;
  readonly timestamp: number;
  readonly sessionId?: string;
  readonly directory?: string;
  readonly runtimeId?: string;
  readonly properties?: Record<string, unknown>;
}

export interface RawUpstreamSession {
  readonly id: string;
  readonly directory?: string;
  readonly location?: { readonly directory?: string };
  readonly project?: { readonly worktree?: string };
  readonly projectID?: string;
  readonly parentID?: string | null;
  readonly fork?: { readonly sessionID?: string };
  readonly title?: string;
  readonly time?: {
    readonly created?: number;
    readonly updated?: number;
    readonly archived?: number;
    readonly pinned?: number;
    readonly settled?: number;
  };
  readonly hasChildren?: boolean;
  readonly contentRevision?: number;
  readonly lastSettledTurn?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface LocalProjectInput {
  readonly id: string;
  readonly path: string;
  readonly paths?: readonly string[];
  readonly label?: string;
  readonly iconRef?: string;
  readonly color?: string;
  readonly checkoutRef?: string;
}

export interface DispatchNativeCommandInput {
  readonly sid: string;
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly localDirectory: string;
  readonly commandId: string;
  readonly nativeInputId: string;
  readonly kind: CommandKind;
  readonly pendingId?: string;
  readonly writerEpoch: number;
  readonly expectedRevision?: number;
  readonly body: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface DispatchNativeCommandResult {
  readonly status: 'accepted' | 'completed' | 'rejected' | 'pending';
  readonly nativeInputId?: string;
  readonly contentRevision?: number;
  readonly result?: Record<string, unknown>;
  readonly errorCode?: string;
}

export interface LocalSearchHit {
  readonly nativeSessionId?: string;
  readonly sid?: string;
  readonly messageId?: string;
  readonly position?: number;
  readonly snippet: string;
  readonly title?: string;
  readonly score?: number;
  readonly updatedAt?: number;
}

export interface RenameNativeSessionInput {
  readonly nativeSessionId: string;
  readonly title: string;
  readonly runtimeId?: string;
  readonly directory?: string;
  readonly signal?: AbortSignal;
}

export type RenameNativeSessionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

export interface LocalSessionSource {
  readonly generate?: (nativeSessionId: string, runtimeId: string, prompt: string, signal: AbortSignal) => Promise<string>;
  readonly listCommands?: (runtimeId: string, directory: string, signal: AbortSignal) => Promise<readonly Record<string, unknown>[]>;
  readonly listSessionsPage?: (input: {
    readonly runtimeId?: string;
    readonly directory?: string;
    readonly cursor?: string | null;
    readonly limit?: number;
    readonly includeArchived?: boolean;
    readonly includeChildren?: boolean;
  }) => Promise<{
    readonly items: readonly RawUpstreamSession[];
    readonly nextCursor: string | null;
    readonly truncated?: boolean;
  }>;
  readonly getSession?: (nativeSessionId: string, runtimeId?: string) => Promise<RawUpstreamSession | null>;
  readonly renameSession?: (input: RenameNativeSessionInput) => Promise<RenameNativeSessionResult>;
  readonly loadTranscriptPage?: (input: {
    readonly nativeSessionId: string;
    readonly runtimeId?: string;
    readonly before?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  }) => Promise<{
    readonly messages: readonly unknown[];
    readonly next: string | null;
    readonly contentRevision?: number;
    readonly eventCut?: number;
  }>;
  readonly nextPrompt?: (nativeSessionId: string) => string;
  readonly getLiveState?: (nativeSessionId: string, runtimeId?: string, children?: readonly SessionChild[], directory?: string) => Promise<SessionLiveState | null>;
  readonly subscribeSessionEvents?: (input: {
    readonly child?: (nativeId: string) => SessionChild | undefined;
    readonly nativeSessionId: string;
    readonly runtimeId?: string;
    readonly afterSeq?: number;
    readonly onEvent: (event: SourceSessionEvent) => void;
  }) => Promise<{
    readonly eventCut: number | null;
    readonly earliestSeq?: number;
    readonly unsubscribe: () => void;
  }> | {
    readonly eventCut: number | null;
    readonly earliestSeq?: number;
    readonly unsubscribe: () => void;
  };
  readonly dispatchCommand?: (input: DispatchNativeCommandInput) => Promise<DispatchNativeCommandResult>;
  readonly reconcileNativeInput?: (input: {
    readonly nativeSessionId: string;
    readonly nativeInputId: string;
    readonly runtimeId?: string;
  }) => Promise<'accepted' | 'completed' | 'rejected' | 'not_found' | 'unknown'>;
  readonly searchLocal?: (input: {
    readonly query: string;
    readonly directories?: readonly string[];
    readonly limit?: number;
    readonly cursor?: string;
    readonly signal?: AbortSignal;
  }) => Promise<{
    readonly hits: readonly LocalSearchHit[];
    readonly nextCursor?: string | null;
    readonly complete: boolean;
  }>;
  readonly getPendingSideEffects?: (nativeSessionId: string, runtimeId?: string) => Promise<number>;
  readonly exportEngineState?: (nativeSessionId: string, runtimeId?: string) => Promise<{
    readonly exportable: boolean;
    readonly stateDigest?: string;
    readonly worktreeRef?: string;
    readonly reason?: string;
  }>;
  readonly subscribeCatalogEvents?: (input: {
    readonly afterSeq?: number;
    readonly onEvent: (event: CatalogSourceEvent) => void | Promise<void>;
  }) =>
    | Promise<{ readonly latestSeq: number; readonly unsubscribe: () => void }>
    | { readonly latestSeq: number; readonly unsubscribe: () => void };
  readonly uploadAttachment?: (input: {
    readonly attachmentId: string;
    readonly temporary: boolean;
    readonly expectedSize: number;
    readonly expectedSha256: string;
    readonly mime: string;
    readonly filename: string;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly signal?: AbortSignal;
  }) => Promise<{
    readonly path: string;
    readonly size: number;
    readonly mime: string;
    readonly sha256: string;
  }>;
}

export interface CatalogChangeNotification {
  readonly scope: string;
  readonly revision: number;
  readonly keys: readonly string[];
  readonly vector: Record<string, number>;
}

export interface CatalogReplicaSync {
  readonly actorId?: string;
  readonly paused?: boolean;
  scopes?(): readonly string[];
  sync(scope?: string): Promise<SyncSummary>;
  onSync?(listener: (summary: SyncSummary) => void): () => void;
}

export type MirrorJoinPhase =
  | 'preparing_local'
  | 'uploading_local'
  | 'receiving_remote'
  | 'merging_changes'
  | 'verifying_integrity'
  | 'waiting_peers'
  | 'ready';

export interface MirrorJoinProgress {
  readonly phase: MirrorJoinPhase;
  readonly mirrorReady: boolean;
  readonly localScanComplete: boolean;
  readonly partialDirectories: readonly string[];
  readonly syncedScopes: number;
  readonly totalScopes: number;
  readonly updatedAt: number;
  readonly lastError?: string;
}

export interface CatalogOptions {
  readonly subscribeTaskChanges?: (listener: () => void) => () => void;
  readonly gatewayId?: string;
  readonly runtimeId?: string;
  readonly deviceName?: string;
  readonly db?: SqliteDb;
  readonly partitionCapacity?: number;
  readonly now?: () => number;
  readonly publishServices?: boolean;
  readonly getFleetAccess?: () => AgentHostAccess | Promise<AgentHostAccess>;
  readonly listLocalProjects?: () => Promise<readonly LocalProjectInput[]>;
  readonly resolveDeviceName?: (deviceId: string, instanceId?: string) => string | undefined;
  readonly sessionSource?: LocalSessionSource;
  readonly authorize?: (check: PolicyCheckInput) => PolicyDecision | Promise<PolicyDecision>;
  readonly onCatalogChanged?: (notification: CatalogChangeNotification) => void;
  /** Optional direct event bus for incremental session & project ingestion (also read from gateway-adapter if provided). */
  readonly eventBus?: Pick<CanonicalEventBusService, 'latestSeq' | 'replaySince' | 'onEvent'>;
  /** Trigger non-blocking initial project/session sync after startup (default true). */
  readonly autoSyncOnStart?: boolean;
  /**
   * Authoritative first-device (epoch 1 / network creator) signal for mirror bootstrap.
   * Without this proof, admission requires a verified merge.
   */
  readonly isFirstDevice?: () => boolean;
  /** Live roster for an operator-designated first mirror after server provisioning. */
  readonly handoffPeers?: () => Promise<readonly string[] | null>;
  /**
   * Optional replica synchronization handle for initial mirror merge coordination.
   * When omitted, `context.replica` is duck-typed if it implements `sync`.
   */
  readonly replicaSync?: CatalogReplicaSync;
  /** Base retry delay in ms for failed initial scan or mirror merge attempts (default 250). */
  readonly mirrorRetryBaseMs?: number;
  /** Max retry delay in ms for failed initial scan or mirror merge attempts (default 5000). */
  readonly mirrorRetryMaxMs?: number;
  /** Optional observer notified whenever mirror join phase or progress changes. */
  readonly onJoinProgress?: (progress: MirrorJoinProgress) => void;
}

export interface CatalogEnvelope<T = unknown> {
  readonly requestId: string;
  readonly servingInstance: InstanceRef;
  readonly revision?: number;
  readonly coverage?: Record<string, Record<string, number>>;
  readonly complete?: boolean;
  readonly missingScopes?: readonly string[];
  readonly data?: T;
  readonly error?: { readonly code: string; readonly message: string; readonly details?: unknown };
}

export interface CatalogFeature extends Feature {
  resolveKnowledgeSource(nativeId: string): { catalogSid: string; catalogProjectId: string } | undefined;
  readonly spaceId: string;
  readonly selfInstance: InstanceRef;
  isMirrorReady(): boolean;
  getJoinProgress(): MirrorJoinProgress;
  localPreviewRoot(locationId: string, principal: Identity, full: boolean): Promise<string | undefined>;
  getInitialJoinProgress(): MirrorJoinProgress | null;
  retryInitialJoin(): boolean;
  ready(): Promise<void>;
  reconcilePendingReceipts(): Promise<{
    readonly reconciled: number;
    readonly unknown: number;
    readonly accepted: number;
    readonly completed: number;
    readonly rejected: number;
  }>;
  syncFromLocal(input?: {
    readonly directories?: readonly string[];
    readonly runtimeId?: string;
    readonly includeArchived?: boolean;
    readonly includeChildren?: boolean;
    readonly full?: boolean;
  }): Promise<{
    readonly syncedProjects: number;
    readonly syncedSessions: number;
    readonly partialDirectories: readonly string[];
    readonly complete: boolean;
  }>;
  syncProjectsIncremental(): Promise<{
    readonly syncedProjects: number;
    readonly changedProjects: number;
  }>;
  ingestSourceEvent(event: CatalogSourceEvent): Promise<void>;
  close(): Promise<void>;
}

export type VectorClock = Record<string, number>;
export type VectorOrder = 'equal' | 'dominates' | 'behind' | 'concurrent';
export type SwarmHandler = (request: Request, caller: Caller) => Promise<Response>;
export type OfferFilterInput = {
  readonly offers: readonly Offer[];
  readonly spaceId: string;
  readonly now: number;
  readonly requiredProtocolVersion?: number;
  readonly targetDeviceId?: string;
  readonly targetInstanceId?: string;
  readonly requiredScope?: string;
  readonly minimumCoverage?: Record<string, VectorClock>;
  readonly excludeDeviceIds?: ReadonlySet<string>;
};
