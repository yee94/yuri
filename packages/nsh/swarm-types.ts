/**
 * Shared contract types for Yuri Swarm (Y1/Y3) on NSH.
 * Mirrors packages/gateway/src/domains/swarm/contracts.ts, TN-api.md, and YC-api.md.
 */

export type SwarmIdentity = Readonly<{
  issuerId: string;
  accountId: string;
  networkId: string;
  appId: string;
  deviceId: string;
  instanceId: string;
}>;

export type SwarmOffer = Readonly<{
  id: string;
  service: string;
  instanceId: string;
  deviceId: string;
  revision: string;
  expiresAt: number;
  generation?: number;
  major?: number;
  features?: readonly string[];
  metadata: Readonly<Record<string, unknown>>;
}>;

export type SwarmRoutePath = 'local' | 'lan' | 'ipv6' | 'udp' | 'relay';

export type SwarmRoute = Readonly<{
  offer: SwarmOffer;
  path: SwarmRoutePath;
  endpoint?: string;
  rttMs?: number;
  failureRate?: number;
  load?: number;
  observedAt: number;
  expiresAt: number;
}>;

export type SwarmCoverageVector = Readonly<Record<string, number>>;
export type SwarmScopeVectors = Readonly<Record<string, SwarmCoverageVector>>;

export type SwarmDeviceSummary = Readonly<{
  deviceId: string;
  name: string;
  online: boolean;
  mirrorReady?: boolean;
  services: readonly string[];
}>;

export type SwarmAccountState =
  | 'unconfigured'
  | 'unavailable'
  | 'signed_out'
  | 'pending'
  | 'active'
  | 'rejected'
  | 'expired'
  | 'revoked';

export type SwarmStatus = Readonly<{
  available: boolean;
  connected: boolean;
  mirrorReady?: boolean;
  accountState?: SwarmAccountState;
  directoryUrl?: string;
  issuerId?: string;
  hasBuiltInProfile?: boolean;
  usingBuiltInProfile?: boolean;
  deviceId?: string;
  instanceId?: string;
  accountId?: string;
  networkId?: string;
  pendingJoinRequestId?: string;
  pendingCount?: number;
  self?: SwarmIdentity;
  membershipEpoch?: number;
  devices: readonly SwarmDeviceSummary[];
  reason?: string;
  vpnFree?: boolean;
}>;

export type SwarmOpenErrorCode =
  | 'unavailable'
  | 'transportFailedBeforeDispatch'
  | 'stale_offer'
  | 'unsupported'
  | 'denied'
  | 'revoked'
  | 'cancelled'
  | 'delivery_unknown'
  | 'stale_membership'
  | 'cursor_expired'
  | 'not_signed_in'
  | 'already_signed_in'
  | 'issuer_mismatch'
  | 'invalid_ticket'
  | 'ticket_expired'
  | 'invalid_argument';

export type SwarmLoginTicket = Readonly<{
  ticket: string;
  expiresAt: number;
  issuerId: string;
}>;

export type SwarmRedeemLoginTicketResult = Readonly<{
  state: SwarmAccountState;
  accountId: string;
  networkId: string;
  deviceId?: string;
  instanceId?: string;
  joinRequest?: Readonly<Record<string, unknown>>;
  decision?: Readonly<Record<string, unknown>>;
  vpnFree?: boolean;
}>;

export class SwarmError extends Error {
  readonly code: SwarmOpenErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: SwarmOpenErrorCode, message?: string, details?: Readonly<Record<string, unknown>>) {
    super(message ?? code);
    this.name = 'SwarmError';
    this.code = code;
    this.details = details;
  }
}

export function isSwarmError(value: unknown): value is SwarmError {
  return value instanceof SwarmError;
}

export type SwarmNetworkEnvironment = Readonly<{
  online: boolean;
  transportType: 'wifi' | 'cellular' | 'wired' | 'other' | 'none';
  lanAllowed: boolean;
  relayAllowed: boolean;
  offlineDirectAllowed: boolean;
  externalVpnActive: boolean;
}>;

export type SwarmCatalogCollection = 'projects' | 'sessions' | 'archives' | 'tasks';

export type SwarmCatalogSessionRow = Readonly<{
  sid: string;
  spaceId: string;
  projectId: string;
  locationId: string;
  parentSid?: string;
  forkSourceSid?: string;
  title: string;
  sourceDeviceName?: string;
  writer: Readonly<{
    deviceId: string;
    gatewayId: string;
    runtimeId: string;
    epoch: number;
  }>;
  contentRevision: number;
  lastSettledTurn?: string;
  activityUpdatedAt: number;
  createdAt: number;
  updatedAt: number;
  archivedAt: number;
  pinnedAt?: number;
  taskArchivedAt?: number;
  projectArchivedAt?: number;
  readWatermark: number;
  manualUnread: boolean;
  hasReplica: boolean;
  replicaRefs: readonly string[];
  partitionScope: string;
  readOnly?: boolean;
  anchor: string;
}>;

export type SwarmCatalogPageRequest = Readonly<{
  collection: SwarmCatalogCollection;
  filter?: Readonly<Record<string, unknown>>;
  afterAnchor?: string;
  limit?: number;
  minimumCoverage?: SwarmScopeVectors;
}>;

export type SwarmServingInstance =
  | string
  | Readonly<{
      deviceId?: string;
      gatewayId: string;
      runtimeId?: string;
    }>;

export type SwarmCatalogPageResponse<TItem = Record<string, unknown>> = Readonly<{
  requestId: string;
  servingInstance: SwarmServingInstance;
  revision: string;
  coverage: SwarmScopeVectors;
  complete: boolean;
  missingScopes: readonly string[];
  data: Readonly<{
    items: readonly TItem[];
    nextAnchor?: string;
    preserved?: boolean;
    requiredCoverage?: SwarmScopeVectors;
  }>;
}>;

export type SwarmCommandStatus =
  | 'persisted'
  | 'sent'
  | 'admitted'
  | 'duplicate'
  | 'conflict'
  | 'pending'
  | 'completed'
  | 'rejected'
  | 'unknown';

export type SwarmCommandReceipt = Readonly<{
  id: string;
  kind: string;
  sid?: string;
  projectId?: string;
  commandId: string;
  targetInstanceId: string;
  targetDeviceId: string;
  writerEpoch?: number;
  digest: string;
  status: SwarmCommandStatus;
  nativeInputId?: string;
  createdAt: number;
  updatedAt: number;
}>;

export type SwarmWatchEvent =
  | Readonly<{ type: 'snapshot'; service: string; snapshotId: string; items: readonly SwarmOffer[]; cursor: string }>
  | Readonly<{
      type: 'added' | 'changed' | 'removed';
      service: string;
      previousCursor: string;
      cursor: string;
      instanceId: string;
      deviceId: string;
      offerId: string;
      generation?: number;
      revision?: string;
      offer?: SwarmOffer;
      reason?: 'withdrawn' | 'expired' | 'revoked';
    }>
  | Readonly<{
      type: 'stale';
      service: string;
      lastCursor: string;
      reason: 'cursor_expired' | 'expired' | 'revoked' | 'disconnected';
    }>;
