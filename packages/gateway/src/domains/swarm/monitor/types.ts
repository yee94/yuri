import type { Feature, Identity, Network, Offer } from '../contracts.ts';
import type { NetworkObservationEvent, NetworkService } from '../network/index.ts';
import type {
  FolioCheckpointBundle,
  FolioCheckpointManifest,
  FolioRange,
  FolioVector,
  PeerSyncResult,
  ReplicaInstance,
  SyncSummary,
} from '../replica/index.ts';

export type SwarmServiceHealth = 'healthy' | 'degraded' | 'unavailable' | 'unknown';
export type SwarmServiceTransport = 'local' | 'direct' | 'relay' | 'unknown';

export interface SwarmServiceOfferView {
  readonly service: string;
  readonly instanceId: string;
  readonly deviceId: string;
  readonly deviceName?: string;
  readonly revision: string;
  readonly health: SwarmServiceHealth;
  readonly transport: SwarmServiceTransport;
  readonly latencyMs?: number;
  readonly expiresAt?: number;
}

export interface SwarmServicesResponse {
  readonly services: readonly SwarmServiceOfferView[];
}

export type SwarmTrafficTransport = 'local' | 'direct' | 'relay' | 'udp' | 'unknown';
export type SwarmTrafficStatus = 'active' | 'completed' | 'failed' | 'unknown';

export interface SwarmTrafficSummary {
  readonly activeStreams: number;
  readonly bytesSent: number;
  readonly bytesReceived: number;
  readonly retransmits: number;
}

/** Host-local, never replicated. Refs are temporary and unique within a workspace.
 * Counters are cumulative within a work item. elapsedMs is monotonic from run start. */
export interface ReplicaProgressInput {
  readonly runRef: string;
  readonly workRef: string;
  readonly attemptRef?: string;
  readonly streamId?: string;
  readonly transferRef?: string;
  readonly callId?: string;
  readonly sourceDeviceId?: string;
  readonly scopeClass: 'catalog' | 'body' | 'config' | 'knowledge' | 'other';
  readonly state: 'started' | 'local_ready' | 'mirror_ready' | 'receiving' | 'waiting' | 'verifying' | 'committing' | 'applied' | 'completed' | 'failed' | 'cancelled';
  readonly elapsedMs: number;
  readonly waitReason?: 'source_lost' | 'no_source' | 'dependency' | 'verification' | 'storage' | 'permission' | 'paused' | 'upstream_ack' | 'network' | 'unknown';
  readonly gaps?: number;
  readonly inFlightBytes?: number;
  readonly stagedBytes?: number;
  readonly receivedBytes?: number;
  readonly duplicateBytes?: number;
  readonly appliedOps?: number;
  readonly pendingAcks?: number;
  readonly missingSources?: number;
  readonly lastDurableMs?: number;
  readonly verifyMs?: number;
  readonly commitMs?: number;
  readonly reassigned?: number;
  readonly reassignedBytes?: number;
  /** Only a real reconciliation cycle can advance the stall counter. */
  readonly cycle?: number;
  readonly sourceAvailable?: boolean;
  readonly paused?: boolean;
}

export interface SyncTimelineEntry extends Omit<ReplicaProgressInput, 'runRef' | 'workRef' | 'attemptRef' | 'streamId' | 'sourceDeviceId' | 'transferRef' | 'callId' | 'cycle' | 'sourceAvailable' | 'paused'> {
  readonly run: number;
  readonly work: number;
  readonly stream?: number;
  readonly attempt?: number;
  readonly source?: number;
  readonly transfer?: number;
  readonly call?: number;
  readonly sourceChanged?: boolean;
  readonly stalled?: boolean;
}

export interface TrafficRouteSegment {
  readonly stream?: number;
  readonly segment: number;
  readonly transport: SwarmTrafficTransport;
  readonly attempt?: number;
  readonly route?: number;
  readonly relayCount?: number;
  readonly candidateCount?: number;
  readonly sampleAgeMs?: number;
  readonly rttMs?: number;
  readonly goodputBps?: number;
  readonly queueMs?: number;
  readonly handshakeMs?: number;
  readonly goal?: string;
  readonly decision?: string;
  readonly confidence?: string;
  readonly reason?: string;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly flapping?: boolean;
}

export interface SwarmTrafficEntry {
  readonly routes?: readonly TrafficRouteSegment[];
  readonly callId: string;
  readonly operation: string;
  readonly sourceDevice: string;
  readonly targetDevice: string;
  readonly transport: SwarmTrafficTransport;
  readonly status: SwarmTrafficStatus;
  readonly reason?: string;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly retransmits?: number;
  readonly firstByteMs?: number;
  readonly durationMs?: number;
  readonly startedAt?: number;
  readonly detail?: Record<string, string | number | boolean>;
}

export interface SwarmTrafficResponse {
  readonly timeline?: readonly SyncTimelineEntry[];
  readonly summary: SwarmTrafficSummary;
  readonly entries: readonly SwarmTrafficEntry[];
}

export interface TrafficRecordInput {
  readonly callId: string;
  readonly operation: string;
  readonly sourceDevice?: string;
  readonly targetDevice?: string;
  readonly transport?: SwarmTrafficTransport | string;
  readonly status: SwarmTrafficStatus;
  readonly reason?: string;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly wireBytesSent?: number;
  readonly wireBytesReceived?: number;
  readonly retransmits?: number;
  readonly firstByteMs?: number;
  readonly durationMs?: number;
  readonly startedAt?: number;
  readonly detail?: Record<string, unknown>;
}

export type SwarmSyncOverallState = 'idle' | 'syncing' | 'paused' | 'offline' | 'unavailable';
export type SwarmSyncScopeState = 'synced' | 'syncing' | 'pending' | 'stale' | 'error';

export interface SwarmSyncHostedView {
  readonly enabled: boolean;
  readonly confirmed: boolean;
  readonly estimatedBytes?: number;
  readonly hostedScopes: readonly string[];
}

export interface SwarmSyncScopeView {
  readonly scope: string;
  readonly label?: string;
  readonly state: SwarmSyncScopeState;
  readonly appliedEntries?: number;
  readonly totalEntries?: number;
  readonly remainingBytes?: number;
  readonly vector?: Record<string, number>;
  readonly lastSyncedAt?: number;
  readonly reason?: string;
}

export interface SwarmSyncStatusResponse {
  readonly mirrorReady?: boolean;
  readonly state: SwarmSyncOverallState;
  readonly paused: boolean;
  readonly hosted: SwarmSyncHostedView;
  readonly allowRelayTransit: boolean;
  readonly lastSyncedAt?: number;
  readonly missingSources: readonly string[];
  readonly scopes: readonly SwarmSyncScopeView[];
}

export interface SwarmSyncPolicyPatch {
  readonly hostedEnabled?: boolean;
  readonly hostedConfirmed?: boolean;
  readonly allowRelayTransit?: boolean;
  readonly paused?: boolean;
}

export interface SwarmSyncPolicySnapshot {
  readonly hostedEnabled: boolean;
  readonly hostedConfirmed: boolean;
  readonly allowRelayTransit: boolean;
  readonly paused: boolean;
  readonly updatedAt: number;
}

export interface HostedRecoverySource {
  readonly sourceId: string;
  readonly deviceId: string;
  readonly kind: 'device' | 'nas' | 'offline_backup';
  readonly verified: boolean;
}

export interface HostedSpaceStatus {
  readonly reachable: boolean;
  readonly mode?: 'hosted' | 'journal' | 'peer';
  readonly v2Enabled?: boolean;
  readonly status?: string;
  readonly policyEpoch?: number;
  readonly usedBytes?: number;
  readonly maxBytes?: number;
  readonly blockCount?: number;
  readonly overQuota?: boolean;
  readonly checkpointRevision?: number;
  readonly independentlyRecoverable?: boolean;
  readonly hasJournalGap?: boolean;
  readonly reason?: string;
}

export interface HostedCheckpointPublishResult {
  readonly checkpointId: string;
  readonly revision: number;
  readonly scope: string;
  readonly policyEpoch: number;
  readonly blockCount: number;
  readonly bytesUploaded: number;
}

export interface HostedCheckpointListItem {
  readonly checkpointId: string;
  readonly revision: number;
  readonly scope: string;
  readonly formatEpoch: number;
  readonly policyEpoch: number;
  readonly complete: boolean;
  readonly missingBlocks: readonly string[];
  readonly createdAt: number;
}

export type HostedCheckpointDownloadResult =
  | {
      readonly ok: true;
      readonly checkpointId: string;
      readonly revision: number;
      readonly scope: string;
      readonly policyEpoch: number;
      readonly manifest: FolioCheckpointManifest;
      readonly parts: ReadonlyMap<string, Uint8Array>;
      readonly bytesDownloaded: number;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly scope: string;
      readonly checkpointId?: string;
      readonly missingBlocks?: readonly string[];
      readonly reason: string;
    };

export interface HostedPushScopeResult {
  readonly scope: string;
  readonly ok: boolean;
  readonly checkpointId?: string;
  readonly revision?: number;
  readonly blockCount?: number;
  readonly bytesUploaded?: number;
  readonly code?: string;
  readonly reason?: string;
}

export interface HostedPushSummary {
  readonly ok: boolean;
  readonly scopes: readonly HostedPushScopeResult[];
}

export interface HostedRestoreScopeResult {
  readonly scope: string;
  readonly ok: boolean;
  readonly restored: boolean;
  readonly checkpointId?: string;
  readonly revision?: number;
  readonly vector?: FolioVector;
  readonly preservedVector?: FolioVector;
  readonly bytesDownloaded?: number;
  readonly missingBlocks?: readonly string[];
  readonly code?: string;
  readonly reason?: string;
}

export interface HostedRestoreSummary {
  readonly ok: boolean;
  readonly scopes: readonly HostedRestoreScopeResult[];
}

export type HostedSyncAction = 'pushed' | 'restored' | 'noop' | 'conflict' | 'skipped' | 'failed';

export interface HostedSyncScopeResult {
  readonly scope: string;
  readonly action: HostedSyncAction;
  readonly ok: boolean;
  readonly checkpointId?: string;
  readonly revision?: number;
  readonly vector?: FolioVector;
  readonly preservedVector?: FolioVector;
  readonly remoteVector?: FolioVector;
  readonly blockCount?: number;
  readonly bytesUploaded?: number;
  readonly bytesDownloaded?: number;
  readonly missingBlocks?: readonly string[];
  readonly code?: string;
  readonly reason?: string;
}

export interface HostedSyncSummary {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly code?: string;
  readonly reason?: string;
  readonly scopes: readonly HostedSyncScopeResult[];
}

export interface HostedFolioConfig {
  readonly baseUrl: string;
  readonly space: string;
  readonly deviceToken: string;
  /** 32-byte raw AES-256 key or 64-char hex string. Required unless `recoveryKey` is supplied. */
  readonly encryptionKey?: Uint8Array | string;
  /** Account/space recovery key used to derive the space-bound AES-256-GCM key via HKDF-SHA256. */
  readonly recoveryKey?: string;
  readonly adminBaseUrl?: string;
  readonly adminToken?: string;
  readonly scopes?: readonly string[];
  readonly chunkBytes?: number;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

export interface HostedSyncAdapter {
  readonly scopes?: readonly string[];
  readonly chunkBytes?: number;
  readonly hasEncryptionKey?: boolean;
  getStatus(signal?: AbortSignal): Promise<HostedSpaceStatus>;
  enableHosted(signal?: AbortSignal): Promise<HostedSpaceStatus>;
  disableHosted(
    recoverySource: HostedRecoverySource,
    signal?: AbortSignal,
  ): Promise<{ readonly mode: 'peer' | 'journal' | 'hosted'; readonly remoteWritesStopped?: boolean }>;
  uploadCheckpoint?(params: {
    readonly scope: string;
    readonly identity: Identity;
    readonly bundle: FolioCheckpointBundle;
    readonly signal?: AbortSignal;
  }): Promise<HostedCheckpointPublishResult>;
  listCheckpoints?(signal?: AbortSignal): Promise<readonly HostedCheckpointListItem[]>;
  downloadCheckpoint?(params: {
    readonly scope: string;
    readonly identity: Identity;
    readonly checkpointId?: string;
    readonly signal?: AbortSignal;
  }): Promise<HostedCheckpointDownloadResult>;
  zeroize?(): void;
}

export interface SyncResultMeta {
  readonly scope?: string;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly trigger?: 'manual' | 'periodic' | 'push' | 'catchup';
}

export interface CreateMonitorContext {
  readonly canSyncScope?: (deviceId: string, scope: string) => boolean;
  readonly isMirrorReady?: () => boolean;
  readonly network: Network;
  readonly replica: ReplicaInstance;
  readonly dataDir: string;
  readonly accounts: NetworkService;
}

export interface MonitorOptions {
  /** Workspace-owned store opened before the first service publication. */
  readonly store?: import('./store.ts').MonitorStore;
  /** Known service names to query in addition to defaults and observed/status services. */
  readonly services?: readonly string[];
  /** Optional F6 hosted Folio v2 configuration or custom adapter. */
  readonly hosted?: HostedFolioConfig | HostedSyncAdapter | null;
  /** Optional explicit list of scopes eligible for F6 small-data hosting. */
  readonly hostedScopes?: readonly string[];
  /** Debounce window in ms for coalescing foreground writes into background hosted sync. Default 150. */
  readonly hostedSyncDebounceMs?: number;
  /** Maximum retained traffic entries in the bounded diagnostic ring. Default 200. */
  readonly maxTrafficEntries?: number;
  /** Hook invoked when allowRelayTransit changes (bridge to YN transport policy). */
  readonly onRelayTransitChange?: (allowRelayTransit: boolean) => void | Promise<void>;
  /** Hook invoked when paused state changes (bridge to YR background sync pause/resume). */
  readonly onPauseChange?: (paused: boolean) => void | Promise<void>;
  /** Clock override. Defaults to Date.now. */
  readonly now?: () => number;
}

export interface SwarmMonitorFeature extends Feature {
  recordReplicaProgress(event: ReplicaProgressInput): void;
  getPolicy(): SwarmSyncPolicySnapshot;
  onPolicyChange(listener: (policy: SwarmSyncPolicySnapshot) => void): () => void;
  beginSync(scope?: string): () => void;
  recordSyncResult(summary: SyncSummary, meta?: SyncResultMeta): void;
  recordTraffic(entry: TrafficRecordInput): void;
  getHostedStatus(signal?: AbortSignal): Promise<HostedSpaceStatus | null>;
  /** Export and upload encrypted small-data checkpoints to the configured F6 hosted Folio v2 server. */
  pushHosted(scope?: string, signal?: AbortSignal): Promise<HostedPushSummary>;
  /**
   * Download, verify, decrypt, and atomically install complete small-data checkpoints from F6.
   * Never overwrites prior views or vectors on missing/corrupt blocks, revoked grants, or incomparable local edits.
   */
  restoreFromHosted(
    scope?: string,
    options?: { readonly checkpointId?: string; readonly signal?: AbortSignal },
  ): Promise<HostedRestoreSummary>;
  /**
   * Reconcile small-data scopes with the configured F6 hosted server (restore when cloud is ahead or
   * local is empty, push only when local strictly advances cloud, no-op when unchanged, and fail safely
   * on missing blocks, conflicts, pause, or revocation without overwriting existing views).
   */
  syncHosted(scope?: string, signal?: AbortSignal): Promise<HostedSyncSummary>;
}

export type {
  Feature,
  FolioCheckpointBundle,
  FolioCheckpointManifest,
  FolioRange,
  FolioVector,
  Identity,
  Network,
  NetworkObservationEvent,
  NetworkService,
  Offer,
  PeerSyncResult,
  ReplicaInstance,
  SyncSummary,
};
