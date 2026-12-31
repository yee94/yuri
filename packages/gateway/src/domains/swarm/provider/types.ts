import type { Caller, Feature } from '../contracts.ts';
import type { SwarmConfigProviderLike, SwarmUsageLedgerLike } from './adapters.ts';

export type ProviderHealthLevel = 'healthy' | 'degraded' | 'unknown' | 'unavailable';

export type ProviderExclusionReason =
  | 'offer_expired'
  | 'revision_mismatch'
  | 'credential_version_mismatch'
  | 'auth_rejected'
  | 'rate_limited'
  | 'probe_not_found'
  | 'probe_4xx'
  | 'redirect_unapproved'
  | 'identity_mismatch'
  | 'connect_failed'
  | 'probe_timeout'
  | 'unauthorized'
  | 'revoked'
  | 'unhealthy'
  | 'backoff'
  | 'pre_dispatch_failed'
  | 'self';

export type ProviderCallOutcome =
  | 'ok'
  | 'http_3xx'
  | 'http_4xx'
  | 'http_5xx'
  | 'delivery_unknown'
  | 'stream_interrupted'
  | 'cancelled'
  | 'denied'
  | 'unavailable'
  | 'capability_gap';

export type ProviderTransportKind = 'local' | 'direct' | 'relay' | 'unknown' | 'none';

export interface ProviderAuthInjection {
  readonly header?: string;
  readonly prefix?: string;
  readonly secret: string;
}

export interface ProviderProbeConfig {
  readonly path: string;
  readonly method?: 'GET' | 'HEAD';
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly expectedServiceId?: string;
  readonly serviceIdHeader?: string;
}

export interface ProviderBinding {
  readonly providerId: string;
  readonly baseURL: string;
  readonly bindingRevision: string;
  readonly credentialVersion: string;
  readonly secretRef?: string;
  readonly authorized?: boolean;
  readonly allowRemotePublish?: boolean;
  readonly probe?: ProviderProbeConfig | null;
  readonly allowedRedirectOrigins?: readonly string[];
  readonly allowedProjects?: readonly string[];
  readonly resolveAuth?: (signal?: AbortSignal) => Promise<ProviderAuthInjection | null> | ProviderAuthInjection | null;
}

/** Configuration & credential source injected from YQ (swarm/config). */
export interface ProviderConfigSource {
  readonly getBinding: (providerId: string) => Promise<ProviderBinding | null> | ProviderBinding | null;
  readonly listBindings: () => Promise<readonly ProviderBinding[]> | readonly ProviderBinding[];
  readonly subscribe?: (listener: (providerIds?: readonly string[]) => void) => () => void;
}

export interface ProviderUsageStartEvent {
  readonly requestId: string;
  readonly attemptId: string;
  readonly providerId: string;
  readonly bindingRevision: string;
  readonly executorInstanceId: string;
  readonly exitInstanceId: string;
  readonly executorDeviceId?: string;
  readonly exitDeviceId?: string;
  readonly transport: Exclude<ProviderTransportKind, 'none'>;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly purpose?: string;
  readonly startedAt: number;
}

export interface ProviderUsageFinishEvent {
  readonly requestId: string;
  readonly attemptId: string;
  readonly providerId: string;
  readonly providerRequestId?: string;
  readonly executorInstanceId: string;
  readonly exitInstanceId: string | null;
  readonly executorDeviceId?: string;
  readonly exitDeviceId?: string;
  readonly transport: ProviderTransportKind;
  readonly status: ProviderCallOutcome;
  readonly httpStatus?: number;
  readonly bytesSent: number;
  readonly bytesReceived: number;
  readonly firstByteMs?: number;
  readonly finishedAt: number;
}

export interface ProviderExitTransferEvent {
  readonly requestId: string;
  readonly attemptId: string;
  readonly callerInstanceId: string;
  readonly exitInstanceId: string;
  readonly bytesSent: number;
  readonly bytesReceived: number;
  readonly stage: 'pre_dispatch' | 'dispatched' | 'completed' | 'stream_interrupted' | 'cancelled' | 'denied';
  readonly finishedAt: number;
}

/** Usage & transfer sink injected from YU (swarm/usage). */
export interface ProviderUsageSink {
  readonly onAttemptStart?: (event: ProviderUsageStartEvent) => void | Promise<void>;
  readonly onAttemptFinish?: (event: ProviderUsageFinishEvent) => void | Promise<void>;
  readonly onExitTransfer?: (event: ProviderExitTransferEvent) => void | Promise<void>;
}

export interface LocalHealthObservation {
  readonly level: ProviderHealthLevel;
  readonly eligible: boolean;
  readonly reason?: ProviderExclusionReason;
  readonly httpStatus?: number;
  readonly observedAt: number;
  readonly expiresAt: number;
  readonly retryAfter?: number;
  readonly consecutive5xx: number;
  readonly bindingRevision: string;
  readonly credentialVersion: string;
  readonly networkGeneration: string;
}

export interface RemoteCandidateView {
  readonly instanceId: string;
  readonly deviceId: string;
  readonly health: 'healthy' | 'degraded';
  readonly transport: 'direct' | 'relay' | 'unknown';
  readonly bindingRevision: string;
  readonly credentialVersion: string;
  readonly expiresAt: number;
}

export interface ProviderCapabilityGap {
  readonly runtimeKind: string;
  readonly instanceId?: string;
  readonly reason: string;
  readonly message: string;
  readonly reportedAt: number;
}

export interface ProviderStatusView {
  readonly providerId: string;
  readonly bindingRevision: string;
  readonly credentialVersion: string;
  readonly authorized: boolean;
  readonly localHealth: LocalHealthObservation;
  readonly remoteCandidates: readonly RemoteCandidateView[];
  readonly excludedRemote: ReadonlyArray<{ readonly instanceId: string; readonly reason: ProviderExclusionReason }>;
}

export interface ProviderExcludedCandidate {
  readonly instanceId: string;
  readonly reason: ProviderExclusionReason;
}

export interface ProviderTrafficRecord {
  readonly requestId: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly providerId: string;
  readonly bindingRevision: string;
  readonly projectId?: string;
  readonly sourceInstanceId: string;
  readonly targetInstanceId: string | null;
  readonly transport: ProviderTransportKind;
  readonly excludedCandidates: readonly ProviderExcludedCandidate[];
  readonly switchTimeMs: number;
  readonly bytesSent: number;
  readonly bytesReceived: number;
  readonly retransmits: number;
  readonly firstByteMs?: number;
  readonly httpStatus?: number;
  readonly outcome: ProviderCallOutcome;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export type ProviderReceiptStage =
  | 'not_started'
  | 'pre_dispatch_failed'
  | 'dispatched'
  | 'completed'
  | 'http_error'
  | 'stream_interrupted'
  | 'delivery_unknown'
  | 'cancelled'
  | 'denied';

export interface ProviderReceipt {
  readonly requestId: string;
  readonly attemptId: string;
  readonly callId: string;
  readonly providerId: string;
  readonly bindingRevision: string;
  readonly targetInstanceId: string | null;
  readonly transport: ProviderTransportKind;
  readonly stage: ProviderReceiptStage;
  readonly httpStatus?: number;
  readonly providerRequestId?: string;
  readonly bytesSent: number;
  readonly bytesReceived: number;
  readonly updatedAt: number;
}

export interface ProviderOpenRequest {
  readonly providerId: string;
  readonly pathAndQuery: string;
  readonly method?: string;
  readonly headers?: HeadersInit;
  readonly body?: BodyInit | null;
  readonly signal?: AbortSignal;
  readonly requestId?: string;
  readonly attemptId?: string;
  readonly callId?: string;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly purpose?: string;
  /** Optional expected binding revision; mismatch fails before dispatch. */
  readonly bindingRevision?: string;
}

export interface ProviderOpenResult {
  readonly requestId: string;
  readonly attemptId: string;
  readonly callId: string;
  readonly targetInstanceId: string;
  readonly transport: Exclude<ProviderTransportKind, 'none'>;
  readonly bindingRevision: string;
  readonly response: Response;
  readonly excludedCandidates: readonly ProviderExcludedCandidate[];
  readonly switchTimeMs: number;
}

export interface ProviderFetchInit extends Omit<RequestInit, 'redirect'> {
  readonly requestId?: string;
  readonly attemptId?: string;
  readonly callId?: string;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly purpose?: string;
  readonly bindingRevision?: string;
}

export interface ProviderTrafficQuery {
  readonly projectId?: string;
  readonly requestId?: string;
  readonly callId?: string;
  readonly limit?: number;
}

/** Narrow transport seam injected into llm/, ops/small-model.ts, and runtime/drivers/. */
export interface ProviderTransport {
  readonly open: (input: ProviderOpenRequest) => Promise<ProviderOpenResult>;
  readonly fetch: (providerId: string, pathAndQuery: string, init?: ProviderFetchInit) => Promise<Response>;
  readonly resolveProviderIdByUrl: (url: string) => Promise<string | null>;
  readonly relativePathForUrl?: (providerId: string, requestUrl: string) => Promise<string>;
  readonly hasBinding: (providerId: string) => Promise<boolean>;
  readonly receipt: (requestId: string, attemptId: string) => Promise<ProviderReceipt | null>;
  readonly reportCapabilityGap: (gap: Omit<ProviderCapabilityGap, 'reportedAt'>) => void;
}

export interface ProviderOptions {
  /** Authoritative provider binding/credential source from YQ (accepts `ProviderConfigSource` or YQ `SwarmConfigFeature`). */
  readonly config?: ProviderConfigSource | SwarmConfigProviderLike;
  /** Static initial bindings when `config` is omitted (useful for standalone tests). */
  readonly bindings?: readonly ProviderBinding[];
  /** Usage & exit transfer sink from YU (accepts `ProviderUsageSink` or YU `SwarmUsageFeature`). */
  readonly usage?: ProviderUsageSink | SwarmUsageLedgerLike;
  /** Local HTTP client implementation (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch;
  /** Clock function (defaults to `Date.now`). */
  readonly now?: () => number;
  readonly probeTtlMs?: number;
  readonly probeTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly offerTtlMs?: number;
  readonly degradedBackoffThreshold?: number;
  readonly degradedBackoffMs?: number;
  readonly rateLimitDefaultBackoffMs?: number;
  readonly networkGeneration?: string;
  readonly maxTrafficRecords?: number;
  readonly maxReceipts?: number;
  readonly authorizeCaller?: (
    caller: Caller,
    binding: ProviderBinding,
    projectId?: string,
  ) => boolean | Promise<boolean>;
}

export type ProviderErrorCode =
  | 'provider_not_found'
  | 'unauthorized'
  | 'revoked'
  | 'revision_mismatch'
  | 'unavailable'
  | 'delivery_unknown'
  | 'stream_interrupted'
  | 'duplicate_attempt'
  | 'invalid_path'
  | 'cancelled'
  | 'capability_gap';

export class ProviderDispatchError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number;
  readonly receipt?: ProviderReceipt;
  readonly excludedCandidates?: readonly ProviderExcludedCandidate[];

  constructor(
    code: ProviderErrorCode,
    status: number,
    message: string,
    extras: { receipt?: ProviderReceipt; excludedCandidates?: readonly ProviderExcludedCandidate[] } = {},
  ) {
    super(message);
    this.name = 'ProviderDispatchError';
    this.code = code;
    this.status = status;
    this.receipt = extras.receipt;
    this.excludedCandidates = extras.excludedCandidates;
  }
}

export interface ProviderService extends Feature, ProviderTransport {
  readonly probe: (providerId: string, opts?: { readonly force?: boolean }) => Promise<ProviderStatusView>;
  readonly probeAll: (opts?: { readonly force?: boolean }) => Promise<readonly ProviderStatusView[]>;
  readonly status: (providerId?: string) => Promise<{
    readonly providers: readonly ProviderStatusView[];
    readonly capabilityGaps: readonly ProviderCapabilityGap[];
    readonly networkGeneration: string;
  }>;
  readonly traffic: (query?: ProviderTrafficQuery) => readonly ProviderTrafficRecord[];
  readonly disconnectProject: (projectId: string) => void;
  readonly invalidate: (providerId?: string) => Promise<void>;
  readonly setNetworkGeneration: (generation: string) => Promise<void>;
  readonly syncOffers: () => Promise<void>;
}
