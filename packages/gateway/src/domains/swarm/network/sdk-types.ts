import type { Identity } from '../contracts.ts';

export const TANDEM_EXPECTED_ABI_MAJOR = 1;

export const TANDEM_CAP_BITS = {
  account: 1n << 0n,
  services: 1n << 1n,
  stream: 1n << 2n,
  observe: 1n << 3n,
  media: 1n << 4n,
  offlineDirect: 1n << 5n,
  adaptiveRouting: 1n << 6n,
  relaySet: 1n << 7n,
  relayChain: 1n << 8n,
} as const;

export type TandemCapability = keyof typeof TANDEM_CAP_BITS;

export const TANDEM_REQUIRED_CAPABILITIES: readonly TandemCapability[] = [
  'account',
  'services',
  'stream',
  'observe',
] as const;

export type TandemPrincipal = Identity;

export interface TandemMembership {
  readonly principal: TandemPrincipal;
  readonly membershipEpoch: number;
  readonly allowedServices: readonly string[];
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface TandemJoinRequest {
  readonly requestId: string;
  readonly appId: string;
  readonly networkId: string;
  readonly deviceIdentity: string;
  readonly displayName?: string;
  readonly expiresAt: number;
}

export interface TandemJoinDecision {
  readonly requestId: string;
  readonly decision: 'approved' | 'rejected' | 'expired';
  readonly approver?: TandemPrincipal;
  readonly membershipEpoch: number;
  readonly sealedGrant?: string;
}

export interface TandemOfferKey {
  readonly issuerId: string;
  readonly accountId: string;
  readonly networkId: string;
  readonly appId: string;
  readonly deviceId: string;
  readonly instanceId: string;
  readonly service: string;
  readonly offerId: string;
}

export interface TandemOffer {
  readonly key: TandemOfferKey;
  readonly major: number;
  readonly features?: readonly string[];
  readonly membershipEpoch: number;
  readonly generation: number;
  readonly revision: string;
  readonly expiresAt: number;
  readonly opaqueMetadata: Uint8Array | Record<string, unknown> | string;
}

export type TandemRoutePathKind =
  | 'local'
  | 'lan'
  | 'ipv6'
  | 'udp'
  | 'direct_tcp'
  | 'direct_ipv6'
  | 'direct_udp'
  | 'relay';

export interface RouteIntent {
  readonly goal: 'bulk' | 'interactive' | 'realtime' | 'directFirst';
  readonly direction: 'send' | 'receive' | 'duplex';
  readonly maxRelays?: 0 | 1 | 2;
}

export interface TandemRouteEstimate {
  readonly offerKey: TandemOfferKey;
  readonly sharedBudgetRef?: string;
  readonly path: string;
  readonly relayCount: 0 | 1 | 2;
  readonly setupMs?: number;
  readonly rttMs?: number;
  readonly goodputBps?: number;
  readonly queueMs?: number;
  readonly confidence: number;
}

export interface TandemRoute {
  readonly offerKey: TandemOfferKey;
  readonly generation: number;
  readonly revision: string;
  readonly path: TandemRoutePathKind | string;
  readonly observedAt: number;
  readonly expiresAt: number;
}

export interface TandemLease {
  readonly offerId?: string;
  readonly offerKey?: TandemOfferKey;
  readonly generation?: number;
  readonly revision?: string;
  update(opaqueMetadata: Uint8Array | Record<string, unknown> | string): Promise<void>;
  renew(): Promise<void>;
  withdraw(): Promise<void>;
}

export type TandemWatchEvent =
  | {
      readonly type: 'snapshot';
      readonly snapshotId: string;
      readonly items: readonly TandemOffer[];
      readonly page?: number;
      readonly next?: string | null;
      readonly cursor: string | number;
    }
  | {
      readonly type: 'added' | 'changed' | 'removed';
      readonly previousCursor?: string | number;
      readonly cursor: string | number;
      readonly key: TandemOfferKey;
      readonly generation: number;
      readonly revision: string;
      readonly offer?: TandemOffer;
      readonly reason?: 'withdrawn' | 'expired' | 'revoked' | string;
    }
  | {
      readonly type: 'stale';
      readonly lastCursor: string | number;
      readonly reason: 'cursor_expired' | 'expired' | 'revoked' | 'disconnected' | 'permission_changed' | string;
    };

export type TandemObserveEventKind =
  | 'route_evaluated'
  | 'selected'
  | 'ready'
  | 'route_changed'
  | 'degraded'
  | 'closed'
  | 'revoked'
  | 'stale';

export interface RouteEvidence {
  readonly attemptRef?: string;
  readonly routeRef?: string;
  readonly goal?: string;
  readonly decision?: string;
  readonly confidence?: string;
  readonly relayCount?: number;
  readonly candidateCount?: number;
  readonly sampleAgeMs?: number;
  readonly rttMs?: number;
  readonly goodputBps?: number;
  readonly queueMs?: number;
}

export interface TandemObserveEvent extends Omit<RouteEvidence, 'confidence'> {
  readonly confidence?: string | number;
  readonly streamId: string;
  readonly kind: TandemObserveEventKind | string;
  readonly timestamp?: number;
  readonly atMs?: number;
  readonly service?: string;
  readonly peerAlias?: string;
  readonly nodeAlias?: string;
  /** Optional exact full deviceId for authoritative revocation events (never inferred from truncated aliases). */
  readonly revokedDeviceId?: string;
  readonly reason?: string;
  readonly handshakeMs?: number;
  readonly path?: string;
  readonly previousPath?: string;
  readonly oldPath?: string;
  readonly businessBytesSent?: number;
  readonly businessBytesReceived?: number;
  readonly appBytesTx?: number;
  readonly appBytesRx?: number;
  readonly wireBytesSent?: number;
  readonly wireBytesReceived?: number;
  readonly wireBytesTx?: number;
  readonly wireBytesRx?: number;
  readonly retransmits?: number;
  readonly queueDepth?: number;
}

export interface TandemSubscription<T> {
  [Symbol.asyncIterator]?: () => AsyncIterator<T>;
  subscribe?: (listener: (event: T) => void) => () => void;
  on?: (listener: (event: T) => void) => () => void;
  close?: () => void | Promise<void>;
}

export interface TandemStream {
  readonly streamId: string;
  readonly route: TandemRoute;
  readonly peer: TandemPrincipal;
  readServiceFrame(): Promise<{ type: number; payload: Uint8Array; wireBytes: number } | null>;
  writeServiceFrame(type: number, payload: Uint8Array, lane?: 'interactive' | 'bulk' | 'control'): Promise<number>;
  shutdownWrite(): Promise<void>;
  cancel(reason?: string): Promise<void>;
  close(): Promise<void>;
  sendMediaFrame?(frame: Uint8Array, seq: number, isKeyframe: boolean): Promise<void>;
  sendInput?(event: Uint8Array): Promise<void>;
}

export interface TandemDeviceSummary {
  readonly deviceId: string;
  readonly name: string;
  readonly online: boolean;
  readonly role?: string;
  readonly services: readonly string[];
  readonly pending?: boolean;
}

export interface TandemAccountStatus {
  readonly available: boolean;
  readonly connected: boolean;
  readonly self?: TandemPrincipal;
  readonly membershipEpoch: number;
  readonly devices: readonly TandemDeviceSummary[];
  readonly pendingCount?: number;
  readonly reason?: string;
}

export interface TandemAccountClient {
  register(params: {
    readonly requestId: string;
    readonly accountId: string;
    readonly displayName?: string;
  }): Promise<{
    readonly membership: TandemMembership;
    readonly networkId: string;
    readonly accountRecoveryKey: string;
    readonly appInstanceGrant: string;
  }>;

  signIn(params: {
    readonly requestId: string;
    readonly accountId: string;
    readonly networkId: string;
    readonly displayName?: string;
    readonly accountCredential?: string;
  }): Promise<{
    readonly state: 'active' | 'pending' | 'rejected' | 'expired';
    readonly membership?: TandemMembership;
    readonly joinRequest?: TandemJoinRequest;
    readonly decision?: TandemJoinDecision;
    readonly appInstanceGrant?: string;
  }>;

  listPending(): Promise<readonly TandemJoinRequest[]>;

  approve(params: {
    readonly requestId: string;
    readonly joinRequestId: string;
    readonly expectedEpoch: number;
    readonly allowedServices?: readonly string[];
  }): Promise<TandemJoinDecision>;

  reject(params: {
    readonly requestId: string;
    readonly joinRequestId: string;
    readonly expectedEpoch: number;
  }): Promise<TandemJoinDecision>;

  claimDecision(joinRequestId: string): Promise<{
    readonly state: 'active' | 'pending' | 'rejected' | 'expired';
    readonly membership?: TandemMembership;
    readonly decision?: TandemJoinDecision;
    readonly appInstanceGrant?: string;
  }>;

  revoke(params: {
    readonly requestId: string;
    readonly targetDeviceId: string;
    readonly expectedEpoch: number;
  }): Promise<{
    readonly membershipEpoch: number;
    readonly revokedDeviceId: string;
  }>;

  recover(params: {
    readonly requestId: string;
    readonly accountId: string;
    readonly networkId: string;
    readonly accountRecoveryKey: string;
    readonly expectedEpoch: number;
    readonly displayName?: string;
  }): Promise<{
    readonly membership: TandemMembership;
    readonly appInstanceGrant: string;
  }>;

  signOut(params?: {
    readonly confirmRecoveryOrTransfer?: boolean;
  }): Promise<void>;

  createLoginTicket?(): Promise<{
    readonly ticket: string;
    readonly expiresAt: number;
  }>;

  redeemLoginTicket?(params: {
    readonly ticket: string;
    readonly requestId: string;
    readonly displayName?: string;
  }): Promise<{
    readonly state: 'active' | 'pending' | 'rejected' | 'expired';
    readonly accountId: string;
    readonly networkId: string;
    readonly membership?: TandemMembership;
    readonly joinRequest?: TandemJoinRequest;
    readonly decision?: TandemJoinDecision;
    readonly appInstanceGrant?: string;
  }>;

  status(): Promise<TandemAccountStatus>;
}

export interface TandemKeyStore {
  get(key: string): Promise<Uint8Array | null> | Uint8Array | null;
  set(key: string, value: Uint8Array): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  clear?(): Promise<void> | void;
}

export interface TandemSdkProfile {
  readonly directoryUrl: string;
  readonly relayUrl?: string;
  readonly issuerId: string;
  readonly instanceId: string;
  readonly displayName?: string;
  readonly nativeLibPath?: string;
  readonly directListenHost?: string;
  readonly enableDirectListen?: boolean;
}

export interface TandemSdkPolicy {
  readonly routingMode?: 'off' | 'observe' | 'adaptive';
  readonly allowLocal?: boolean;
  readonly allowLan?: boolean;
  readonly allowIpv6?: boolean;
  readonly allowUdp?: boolean;
  readonly allowRelay?: boolean;
  readonly allowOfflineDirect?: boolean;
  readonly offlineGrantTtlMs?: number;
  readonly maxParallelProbes?: number;
  readonly connectTimeoutMs?: number;
  readonly authorizeOpen?: (info: { readonly principal: TandemPrincipal; readonly service: string; readonly purpose: string }) => boolean;
}

export type TandemInboundHandler = (
  stream: TandemStream,
  caller: { readonly principal: TandemPrincipal; readonly purpose: string; readonly openId: string },
) => void | Promise<void>;

export interface TandemRelayStatus {
  readonly allowRelay: boolean;
  readonly serveRelay: boolean;
  readonly available: boolean;
  readonly reason?: string;
  readonly activeFlows: number;
  readonly wireBytesTx: number;
  readonly wireBytesRx: number;
}

export interface TandemNetworkHandle {
  relayStatus?(): TandemRelayStatus;
  readonly capabilities?: bigint;
  estimate?(offers: readonly TandemOffer[], intent: RouteIntent): readonly TandemRouteEstimate[];
  readonly account: TandemAccountClient;
  readonly currentAppGrant?: string;
  join(networkId: string, appInstanceGrant?: string, appIdOverride?: string): Promise<TandemMembership>;
  publish(
    service: string,
    version: number,
    opaqueMetadata: Uint8Array | Record<string, unknown>,
    handler: TandemInboundHandler,
    options?: {
      readonly offerId?: string;
      readonly features?: readonly string[];
      readonly ttlMs?: number;
      readonly autoRenew?: boolean;
      readonly onlineOnly?: boolean;
    },
  ): Promise<TandemLease>;
  watch(service: string, major?: number, cursor?: string): TandemSubscription<TandemWatchEvent>;
  listOffers?(service: string, major?: number): Promise<readonly TandemOffer[]>;
  refreshOffers?(service: string, major?: number): Promise<readonly TandemOffer[]>;
  getCachedOffers?(service: string): readonly TandemOffer[];
  select(
    eligibleOffers: readonly TandemOffer[],
    options?: { readonly preferLocal?: boolean; readonly preferDirect?: boolean; readonly affinity?: string; readonly intent?: RouteIntent },
  ): readonly TandemRoute[];
  open(
    route: TandemRoute,
    purpose: string,
    callerGrant: string,
    signal?: AbortSignal,
  ): Promise<TandemStream>;
  openRoutes?(
    routes: readonly TandemRoute[],
    purpose: string,
    callerGrant: string,
    signal?: AbortSignal,
  ): Promise<TandemStream>;
  observe(): TandemSubscription<TandemObserveEvent>;
  drainObserveEvents?(limit?: number): readonly TandemObserveEvent[];
  setAllowRelay?(allowed: boolean): void | Promise<void>;
  updatePolicy?(patch: Partial<TandemSdkPolicy>): void | Promise<void>;
  close(): Promise<void>;
}

export interface TandemSdkInfo {
  readonly abiMajor: number;
  readonly abiMinor: number;
  readonly capabilities: readonly TandemCapability[] | bigint;
  readonly vpnRequired?: boolean;
  readonly usesTun?: boolean;
}

export interface TandemSdkDriver {
  readonly info?: TandemSdkInfo;
  open(
    appId: string,
    profile: TandemSdkProfile,
    keyStore: TandemKeyStore,
    policy?: TandemSdkPolicy,
  ): Promise<TandemNetworkHandle>;
}
