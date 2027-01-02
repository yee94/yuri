import type { Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import type { OpenPlanner } from './planner-contract.ts';
import type { ReplicaDiagnosticListener } from './diagnostics.ts';
import type { CheckpointParts } from './checkpoint-parts.ts';

export const FOLIO_CONTRACT_ID = 'folio.replication/1' as const;
export const FOLIO_SERVICE_NAME = 'folio' as const;
export const FOLIO_SYNC_ORIGIN = 'https://folio.swarm.internal' as const;

export const FOLIO_ABI_MAJOR = 1;
export const FOLIO_ABI_MINOR = 1;

export const FOLIO_CAPS = {
  JSON_REDUCE: 1n << 0n,
  INSTANCE_TX: 1n << 1n,
  CHUNKED_READ: 1n << 2n,
  DELTA_TX: 1n << 3n,
  CHECKPOINT_STREAM: 1n << 4n,
  REPLICATION: 1n << 5n,
  PLANNER: 1n << 6n,
  PART_READ: 1n << 7n,
  REQUIRED_REPLICATION:
    (1n << 0n) | (1n << 1n) | (1n << 2n) | (1n << 3n) | (1n << 4n) | (1n << 5n),
} as const;

/** Exact status codes matching Folio/core/folio.h (ABI v1.1). */
export const FOLIO_STATUS = {
  OK: 0,
  ERR_INVALID_ARG: -1,
  ERR_BUFFER_TOO_SMALL: -2,
  ERR_INVALID_HANDLE: -3,
  ERR_BUSY: -4,
  ERR_MALFORMED_JSON: -5,
  ERR_SCOPE_MISMATCH: -6,
  ERR_MISSING_DEPS: -7,
  ERR_INVALID_STATE: -8,
  ERR_NO_PENDING: -9,
  ERR_PENDING_EXISTS: -10,
  ERR_CONFLICT_DUP: -11,
  ERR_INTERNAL: -12,
  ERR_UNSUPPORTED: -13,
  ERR_STALE_BASE: -14,
  ERR_PRUNED_HISTORY: -15,
  ERR_UNAUTHORIZED: -16,
  ERR_CORRUPT_CHECKPOINT: -17,
  ERR_INCOMPARABLE: -18,
  ERR_CANCELLED: -19,
  ERR_FRAME_TOO_LARGE: -20,
} as const;

export type FolioStatusCode = (typeof FOLIO_STATUS)[keyof typeof FOLIO_STATUS];

export type FolioOpKind = 'put' | 'delete' | 'resolve';

export type FolioVector = Record<string, number>;

export interface FolioOp {
  readonly scope: string;
  readonly actor: string;
  readonly seq: number;
  readonly deps: FolioVector;
  readonly key: string;
  readonly kind: FolioOpKind;
  readonly value: string;
}

export interface FolioState {
  readonly scope: string;
  readonly vector: FolioVector;
  readonly heads: Record<string, readonly FolioOp[]>;
}

export interface FolioProgress {
  readonly scope: string;
  readonly vector: FolioVector;
  readonly headKeys: number;
  readonly conflictKeys: number;
  readonly pending: boolean;
  readonly committedBatches: number;
  readonly lastCommittedBatch?: string;
}

export interface FolioRange {
  readonly actor: string;
  readonly fromInclusive: number;
  readonly throughInclusive: number;
}

export interface FolioMissingDep {
  readonly actor: string;
  readonly from: number;
  readonly through: number;
}

export interface FolioCoversInput {
  readonly scope: string;
  readonly formatEpoch?: number;
  readonly vector: FolioVector;
}

export interface FolioCoversResult {
  readonly covers: boolean;
  readonly comparable: boolean;
  readonly missing: readonly FolioMissingDep[];
  readonly reason?: string;
}

export type ReplicaOperation = 'read' | 'write' | 'forward' | 'checkpoint';

export interface FolioKeyPair {
  readonly privateKey: string;
  readonly publicKey: string;
  readonly actor: string;
}

export interface GrantInput {
  readonly grantId?: string;
  readonly issuer: string;
  readonly tenant: string;
  readonly app: string;
  readonly space: string;
  readonly scopes: readonly string[];
  readonly actor: string;
  readonly publicKey: string;
  readonly deviceId: string;
  readonly operations: readonly ReplicaOperation[];
  readonly policyEpoch: number;
  readonly expiresAt: number;
}

export interface SignedGrant extends GrantInput {
  readonly grantId: string;
  readonly signer: string;
  readonly proof: string;
}

export interface EnvelopeInput {
  readonly scope: string;
  readonly formatEpoch?: number;
  readonly policyEpoch: number;
  readonly grant: SignedGrant;
  readonly op: FolioOp;
}

export interface SignedEnvelope {
  readonly scope: string;
  readonly formatEpoch: number;
  readonly policyEpoch: number;
  readonly actor: string;
  readonly signer: string;
  readonly grant: SignedGrant;
  readonly op: FolioOp;
  readonly proof: string;
}

export interface NativeAuthPolicy {
  readonly issuer: string;
  readonly tenant: string;
  readonly app: string;
  readonly space: string;
  readonly scope: string;
  readonly policyEpoch: number;
  readonly nowMs?: number;
  readonly trustedIssuers: readonly string[];
  readonly revokedActors?: readonly string[];
  readonly revokedGrantIds?: readonly string[];
  readonly requiredOperation?: ReplicaOperation;
}

export interface AuthVerifyResult {
  readonly valid: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface FolioNativeAuth {
  generateKeyPair(): FolioKeyPair;
  issueGrant(grant: GrantInput, issuerPrivateKey: string): SignedGrant;
  signEnvelope(envelope: EnvelopeInput, actorPrivateKey: string): SignedEnvelope;
  verifyGrant(grant: SignedGrant, policy: NativeAuthPolicy): AuthVerifyResult;
  verifyEnvelope(envelope: SignedEnvelope, policy: NativeAuthPolicy): AuthVerifyResult;
}

export interface FolioChangedKey {
  readonly key: string;
  readonly heads: readonly FolioOp[];
}

export interface FolioDeltaCandidate {
  readonly txId?: string;
  readonly batchId: string;
  readonly scope: string;
  readonly baseVector: FolioVector;
  readonly nextVector: FolioVector;
  readonly changed: readonly FolioChangedKey[];
  readonly accepted: readonly { readonly actor: string; readonly seq: number }[];
  readonly duplicates: readonly { readonly actor: string; readonly seq: number }[];
}

export interface FolioPendingBatch {
  readonly candidate: FolioDeltaCandidate;
  commit(): void;
  abort(): void;
}

export interface FolioCheckpointPartMeta {
  readonly partId: string;
  readonly byteLength: number;
  readonly digest: string;
}

export interface FolioCheckpointManifest {
  readonly scope: string;
  readonly formatEpoch: number;
  readonly policyEpoch: number;
  readonly checkpointId: string;
  readonly cut: FolioVector;
  readonly parts: readonly FolioCheckpointPartMeta[];
  readonly requiredBlocks: readonly string[];
  readonly signer: string;
  readonly proof: string;
}

export interface FolioCheckpointExportOptions {
  readonly formatEpoch?: number;
  readonly policyEpoch?: number;
  readonly chunkBytes?: number;
  readonly requiredBlocks?: readonly string[];
  readonly signer?: string;
  readonly privateKey?: string;
}

export interface FolioCheckpointInstallOptions {
  readonly formatEpoch?: number;
  readonly policyEpoch?: number;
  readonly maxBytes?: number;
  readonly trustedSigners?: readonly string[];
  readonly allowIncomparable?: boolean;
}

export interface FolioCheckpointBundle {
  readonly manifest: FolioCheckpointManifest;
  readonly parts: ReadonlyMap<string, Uint8Array>;
}

export interface FolioCheckpointInstallResult {
  readonly scope: string;
  readonly checkpointId: string;
  readonly vector: FolioVector;
  readonly changedKeys: readonly string[];
}

export interface FolioScopeHandle {
  readonly scope: string;
  readonly isClosed: boolean;
  stage(batchId: string, expectedVector: FolioVector, ops: readonly FolioOp[]): FolioPendingBatch;
  readState(): FolioState;
  readProgress(): FolioProgress;
  exportCheckpoint?(options?: FolioCheckpointExportOptions): FolioCheckpointBundle;
  close(): void;
}

export interface FolioEngineInfo {
  readonly contract: typeof FOLIO_CONTRACT_ID;
  readonly mode:
    | 'folio-sdk-replication'
    | 'native-ffi-v1.1-replication'
    | 'custom-adapter';
  readonly abiMajor: number;
  readonly abiMinor: number;
  readonly capabilities: bigint;
  readonly hasDeltaTx: boolean;
  readonly hasCheckpointStream: boolean;
  readonly hasReplication: boolean;
  readonly hasNativeAuth: boolean;
  readonly hasPlanner?: boolean;
  readonly hasPartRead?: boolean;
  readonly libraryPath: string;
}

export interface FolioEngineAdapter {
  readonly info: FolioEngineInfo;
  readonly openPlanner?: OpenPlanner;
  readonly checkpointParts?: CheckpointParts;
  readonly auth?: FolioNativeAuth;
  openScope(scope: string, initialState?: FolioState): FolioScopeHandle;
  covers(have: FolioCoversInput, need: FolioCoversInput): FolioCoversResult;
  importCheckpoint?(
    manifest: FolioCheckpointManifest,
    parts: ReadonlyMap<string, Uint8Array>,
    options?: FolioCheckpointInstallOptions & { readonly currentVector?: FolioVector },
  ): FolioScopeHandle;
}

export class FolioError extends Error {
  readonly code: number;
  readonly details?: Record<string, unknown>;

  constructor(code: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'FolioError';
    this.code = code;
    this.details = details;
  }
}

export class FolioAbiError extends FolioError {
  constructor(message: string, code: number = FOLIO_STATUS.ERR_UNSUPPORTED) {
    super(code, message);
    this.name = 'FolioAbiError';
  }
}

export class FolioTrapError extends FolioError {
  readonly trapCode: number;

  constructor(trapCode: number, message: string) {
    super(FOLIO_STATUS.ERR_INTERNAL, `Blood runtime trap (${trapCode}): ${message}`);
    this.name = 'FolioTrapError';
    this.trapCode = trapCode;
  }
}

export interface PeerAccessRule {
  readonly deviceId: string;
  /** Optional instance restriction; if omitted, applies to any verified instance of `deviceId`. */
  readonly instanceId?: string;
  /** Explicitly authorized scope names (or '*' only if explicitly granted by host policy). */
  readonly scopes: readonly string[];
  /** Explicitly allowed operations for this peer on `scopes`. */
  readonly operations: readonly ReplicaOperation[];
}

export interface ReplicaAuthConfig {
  /** Monotonic policy epoch (>= 1). Bumping invalidates stale grants and in-flight syncs. */
  readonly policyEpoch: number;
  /** Trusted Ed25519 issuer public keys (64-char hex) that sign author grants. */
  readonly trustedIssuers: readonly string[];
  /** Local instance Ed25519 private key (64-char hex) for signing local ops via FR native auth. */
  readonly localPrivateKey: string;
  /** Issuer-signed Grant authorizing this instance's actor/device in this space. */
  readonly localGrant: SignedGrant;
  /**
   * Optional per-scope least-privilege grants (recommended when one node holds multiple isolated scopes
   * so an envelope for scope A never reveals the name of scope B inside `grant.scopes`).
   */
  readonly localGrants?: Readonly<Record<string, SignedGrant>>;
  /** Fail-closed bidirectional peer access allowlist (per device & per scope). */
  readonly peerGrants?: readonly PeerAccessRule[];
  /** Optional dynamic authorizer intersected (AND) with built-in space isolation, peerGrants, and revocations. */
  readonly authorizePeer?: (
    principal: Identity,
    scope: string,
    operation: ReplicaOperation,
    direction: 'inbound' | 'outbound',
  ) => boolean;
  /** Revoked device IDs (blocks transport and any author grant bound to that deviceId). */
  readonly revokedDeviceIds?: readonly string[];
  /** Revoked instance IDs (blocks transport to/from that instance). */
  readonly revokedInstanceIds?: readonly string[];
  /** Revoked author actor IDs (blocks applying/forwarding any envelope by that actor). */
  readonly revokedActors?: readonly string[];
  /** Revoked grant IDs (blocks any envelope carrying that grantId). */
  readonly revokedGrantIds?: readonly string[];
  /** Optional verified Offer -> Identity resolver (defaults to binding offer to self's space). */
  readonly resolveOfferPrincipal?: (offer: Offer) => Identity | null;
}

export interface RevokePeerTarget {
  readonly deviceId?: string;
  readonly instanceId?: string;
  readonly actorId?: string;
  readonly grantId?: string;
}

export interface AuthPolicyPatch {
  readonly policyEpoch?: number;
  readonly trustedIssuers?: readonly string[];
  readonly localGrant?: SignedGrant;
  readonly peerGrants?: readonly PeerAccessRule[];
  readonly authorizePeer?: ReplicaAuthConfig['authorizePeer'];
  readonly revokedDeviceIds?: readonly string[];
  readonly revokedInstanceIds?: readonly string[];
  readonly revokedActors?: readonly string[];
  readonly revokedGrantIds?: readonly string[];
}

export interface ScopeCoverage {
  readonly checkpointId?: string;
  readonly manifestDigest?: string;
  readonly scope: string;
  readonly formatEpoch: number;
  readonly applied: FolioVector;
  readonly available: readonly FolioRange[];
}

export interface PeerSyncResult {
  readonly peerInstanceId: string;
  readonly peerDeviceId: string;
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly aborted?: boolean;
  readonly pulledOps: number;
  readonly pushedOps: number;
  readonly scopesSynced: readonly string[];
  readonly gaps: ReadonlyArray<{ readonly scope: string; readonly missing: readonly FolioRange[] }>;
  readonly error?: string;
}

export interface SyncSummary {
  readonly peersAttempted: number;
  readonly peersSucceeded: number;
  readonly peersSkippedUnauthorized: number;
  readonly pulledOps: number;
  readonly pushedOps: number;
  readonly results: readonly PeerSyncResult[];
}

export interface CatchUpScopeStatus {
  readonly scope: string;
  readonly vector: FolioVector;
  readonly complete: boolean;
  readonly gaps: readonly FolioRange[];
}

export interface CatchUpSummary {
  readonly peersAttempted: number;
  readonly peersSucceeded: number;
  readonly peersSkippedUnauthorized: number;
  readonly pulledOps: number;
  readonly pushedOps: number;
  readonly complete: boolean;
  readonly scopes: readonly CatchUpScopeStatus[];
  readonly results: readonly PeerSyncResult[];
}

export interface ReplicaFaultHooks {
  /** Invoked inside F2 after staging in Folio Core and before persisting to SQLite. Throw to simulate DB failure. */
  readonly beforePersist?: (candidate: FolioDeltaCandidate) => void;
  /** Invoked inside F2 after SQLite transaction commits and before Folio Core memory commit(). Throw to simulate mid-commit crash. */
  readonly afterPersistBeforeCommit?: (candidate: FolioDeltaCandidate) => void;
}

export interface LocalIdentityRecord {
  readonly actor: string;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly deviceId: string;
  readonly instanceId: string;
}

export interface PeerKeyAttestation {
  readonly issuerId: string;
  readonly accountId: string;
  readonly networkId: string;
  readonly appId: string;
  readonly subjectDeviceId: string;
  readonly subjectInstanceId: string;
  readonly subjectActor: string;
  readonly subjectPublicKey: string;
  readonly attestorDeviceId: string;
  readonly attestorActor: string;
  readonly attestorPublicKey: string;
  readonly policyEpoch: number;
  readonly issuedAt: number;
  /** Ed25519 signature produced via FR folio_auth_sign over canonical attestation fields */
  readonly grant: SignedGrant;
}

export interface PeerKeyRecord {
  readonly deviceId: string;
  readonly instanceId: string;
  readonly actor: string;
  readonly publicKey: string;
  readonly attestedByDeviceId: string;
  readonly policyEpoch: number;
  readonly verifiedAt: number;
  readonly attestation?: PeerKeyAttestation;
}

export interface HelloIdentityPayload {
  readonly deviceId: string;
  readonly instanceId: string;
  readonly actor: string;
  readonly publicKey: string;
  readonly grant: SignedGrant;
  readonly attestations?: readonly PeerKeyAttestation[];
}

export interface CreateReplicaOptions {
  readonly network: Network;
  readonly dataDir: string;
  /** Check this collection's grant before discovering partitions absent from local storage. */
  readonly discoveryScope?: string;
  /**
   * Optional explicit external-issuer authorization & FR signing configuration.
   * When omitted, replica automatically initializes a persistent local Ed25519 identity
   * via FR native `folio_auth_sign(keygen)` and pins peer public keys exchanged over the
   * mutually authenticated Tandem `Network` channel (zero silent downgrade; FR signing is always enforced).
   */
  readonly auth?: ReplicaAuthConfig;
  /**
   * Optional per-device/per-scope peer authorization hook (kept compatible with existing gateway wiring).
   * Intersected (AND) with space isolation, revocations, and any explicit `peerGrants`.
   */
  readonly authorizePeer?: (
    principal: Identity,
    scope: string,
    operation?: ReplicaOperation,
    direction?: 'inbound' | 'outbound',
  ) => boolean;
  /** Optional explicit per-device & per-scope allowlist rules (equivalent to `auth.peerGrants`). */
  readonly peerGrants?: readonly PeerAccessRule[];
  /** Explicit path to libfolio.{dylib,so,dll}. Overrides YURI_FOLIO_LIB_PATH and packaged native resource. */
  readonly folioLibPath?: string;
  /** Explicit path to Folio/sdk/replication.ts. Overrides YURI_FOLIO_SDK_PATH. */
  readonly folioSdkPath?: string;
  /** Optional custom FolioEngineAdapter (must still satisfy folio.replication/1 + auth signing binding). */
  readonly folioAdapter?: FolioEngineAdapter;
  /** Stable unique actor ID for this writer instance. Defaults to the cryptographic actor derived from local Ed25519 key. */
  readonly actorId?: string;
  /** Background anti-entropy sync interval in ms. Set 0 to disable periodic timer. Default 5000. */
  readonly syncIntervalMs?: number;
  /** Max operations per network sync batch. Default 256. */
  readonly maxBatchOps?: number;
  /** Max UTF-8 bytes per network sync batch. Default 262144 (256 KiB). */
  readonly maxBatchBytes?: number;
  /** Start with bidirectional background sync paused until `setPaused(false)` is called. Default false. */
  readonly paused?: boolean;
  /** Optional F2 crash/failure fault injection hooks for recovery testing. */
  readonly faultHooks?: ReplicaFaultHooks;
  /** Clock function override. Defaults to Date.now. */
  readonly now?: () => number;
  /** Monotonic milliseconds used only for planner leases and diagnostic durations. */
  readonly monotonicNow?: () => number;
  readonly multiSource?: boolean;
}

export interface ReplicaInstance extends Replica {
  readonly actorId: string;
  readonly engineInfo: FolioEngineInfo;
  readonly closed: boolean;
  readonly paused: boolean;
  readonly policyEpoch: number;
  scopes(): readonly string[];
  covers(scope: string, need: FolioVector): boolean;
  sync(scope?: string): Promise<SyncSummary>;
  syncWithOffer(offer: Offer, scope?: string): Promise<PeerSyncResult>;
  /** Pause or resume bidirectional background and inbound/outbound replication sync. */
  setPaused(paused: boolean): void;
  /** Subscribe to automatic and triggered sync cycle results (returns unsubscribe function). */
  onSync(listener: (summary: SyncSummary) => void): () => void;
  onDiagnostic?(listener: ReplicaDiagnosticListener): () => void;
  setMultiSourceEnabled?(enabled: boolean): void;
  /** Trigger catch-up synchronization when a peer comes online or after initial join. */
  onPeerOnline(
    target?: Offer | { readonly deviceId?: string; readonly instanceId?: string },
    options?: { readonly scopes?: readonly string[] },
  ): Promise<CatchUpSummary>;
  /** Grant or expand peer access for a device/scope set and optionally catch up immediately. */
  grantPeerAccess(
    rule: PeerAccessRule,
    options?: {
      readonly policyEpoch?: number;
      readonly localGrant?: SignedGrant;
      readonly catchUp?: boolean;
      readonly scopes?: readonly string[];
    },
  ): Promise<CatchUpSummary | null>;
  /** Catch up authorized scopes across authorized online peers (e.g. after first join or re-authorization). */
  catchUp(options?: {
    readonly scopes?: readonly string[];
    readonly deviceId?: string;
    readonly instanceId?: string;
  }): Promise<CatchUpSummary>;
  /**
   * Synchronously abort in-flight inbound/outbound sync for `deviceId` and force dynamic policy
   * re-evaluation without adding `deviceId` to the permanent revoked table or disrupting other peers.
   */
  invalidatePeerAccess(deviceId: string): void;
  /** Freeze and export a signed F5 checkpoint bundle for `scope` via native Folio Core. */
  exportCheckpoint(
    scope: string,
    options?: { readonly chunkBytes?: number; readonly requiredBlocks?: readonly string[] },
  ): Promise<FolioCheckpointBundle>;
  /**
   * Verify and atomically install an F5 checkpoint for `scope` in a single SQLite transaction.
   * Rejects missing/corrupt parts or incomparable/stale cuts without modifying prior view or vector.
   */
  installCheckpoint(
    scope: string,
    manifest: FolioCheckpointManifest,
    parts: ReadonlyMap<string, Uint8Array> | ReadonlyArray<{ readonly partId: string; readonly bytes: Uint8Array }>,
    options?: FolioCheckpointInstallOptions,
  ): Promise<FolioCheckpointInstallResult>;
  /** Immediately revoke a peer/actor/grant and abort all matching in-flight inbound & outbound syncs. */
  revokePeer(target: RevokePeerTarget, options?: { readonly policyEpoch?: number }): void;
  /** Update authorization policy / epoch and abort any in-flight syncs invalidated by the change. */
  updateAuthPolicy(patch: AuthPolicyPatch): void;
  close(): Promise<void>;
}

export type { Identity, Mutation, Network, Offer, Replica };
