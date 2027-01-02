import crypto from 'node:crypto';
import os from 'node:os';
import type { Identity } from '../contracts.ts';
import {
  normalizeAccessPolicy,
  type InboundAuthorizer,
  type SwarmAccessPolicy,
} from './access-control.ts';
import {
  createSwarmNetworkAdapter,
  type InternalSwarmNetwork,
  type SwarmNetwork,
} from './adapter.ts';
import {
  extractErrorCode,
  isSwarmNetworkError,
  normalizeLoginTicketError,
  normalizeSdkError,
  redactLoginTicketText,
  swarmErrorHttpStatus,
  SwarmNetworkError,
  type SwarmNetworkErrorCode,
} from './errors.ts';
import {
  deletePersistedPendingJoin,
  readPersistedPendingJoin,
  sdkSessionKey,
  syncPendingSdkSessionIdentity,
  writePersistedPendingJoin,
  type PersistedPendingJoin,
} from './pending-join.ts';
import {
  createEncryptedFileKeyStore,
  ensurePersistentInstanceId,
} from './keystore.ts';
import {
  loadTandemSdk,
  parseCapabilities,
  validateSdkDriver,
  type TandemSdkLoader,
} from './loader.ts';
import {
  createObservationBus,
  type NetworkObservationEvent,
} from './observability.ts';
import { resolveDirectoryProfile } from './profile.ts';
import { discoverDirectory, enrollmentUrl, pinDirectory, trialDirectory } from './enrollment.ts';
import type {
  TandemCapability,
  TandemJoinDecision,
  TandemJoinRequest,
  TandemKeyStore,
  TandemMembership,
  TandemNetworkHandle,
  TandemRelayStatus,
} from './sdk-types.ts';

export interface TandemProfileConfig {
  readonly directoryUrl?: string;
  readonly relayUrl?: string;
  readonly issuerId?: string;
  readonly instanceId?: string;
  readonly directListenHost?: string;
  readonly enableDirectListen?: boolean;
}

export interface TandemNetworkPolicy {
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
  /** Base reconnect interval (ms) for recovering persisted login state after directory outage (default 1000ms). */
  readonly reconnectIntervalMs?: number;
  /** Base interval (ms) for background claiming of a pending join approval (default 1500ms). */
  readonly pendingClaimIntervalMs?: number;
  readonly useSystemVpn?: false;
  readonly preloadServices?: readonly string[];
}

export interface CreateNetworkServiceArgs {
  readonly dataDir: string;
  readonly appId?: string;
  readonly deviceName?: string;
  readonly profile?: TandemProfileConfig;
  readonly policy?: TandemNetworkPolicy;
  readonly accessPolicy?: Partial<SwarmAccessPolicy>;
  readonly sdkModulePath?: string;
  readonly nativeLibraryPath?: string;
  readonly sdkLoader?: TandemSdkLoader;
  readonly keyStore?: TandemKeyStore;
  readonly authorizeInbound?: InboundAuthorizer;
  readonly now?: () => number;
}

export interface SwarmDeviceSummary {
  readonly deviceId: string;
  readonly name: string;
  readonly online: boolean;
  readonly services: readonly string[];
  readonly role?: string;
  readonly pending?: boolean;
}

export type AccountLifecycleState =
  | 'unavailable'
  | 'signed_out'
  | 'offline'
  | 'pending'
  | 'active'
  | 'rejected'
  | 'expired'
  | 'revoked';

export interface NetworkStatus {
  readonly relay?: TandemRelayStatus;
  readonly available: boolean;
  readonly connected: boolean;
  readonly directoryUrl?: string;
  readonly self?: Identity;
  readonly devices: readonly SwarmDeviceSummary[];
  readonly reason?: string;
  readonly accountState?: AccountLifecycleState;
  readonly pendingJoinRequestId?: string;
  readonly membershipEpoch?: number;
  readonly pendingCount?: number;
  readonly abiVersion?: { readonly major: number; readonly minor: number };
  readonly capabilities?: readonly TandemCapability[];
}

export type IdentityChangeReason =
  | 'restored'
  | 'registered'
  | 'signed_in'
  | 'recovered'
  | 'epoch_changed'
  | 'offline'
  | 'signed_out'
  | 'revoked'
  | 'expired'
  | 'closed';

export interface IdentityChangeEvent {
  readonly identity: Identity | null;
  readonly previous: Identity | null;
  readonly membershipEpoch?: number;
  readonly reason: IdentityChangeReason;
  readonly network: SwarmNetwork | null;
}

export interface NetworkAccountService {
  register(input: {
    readonly requestId?: string;
    readonly accountId: string;
    readonly displayName?: string;
  }): Promise<{
    readonly state: 'active';
    readonly self: Identity;
    readonly membershipEpoch: number;
    readonly networkId: string;
    readonly accountRecoveryKey: string;
  }>;

  signIn(input: {
    readonly requestId?: string;
    readonly accountId: string;
    readonly networkId: string;
    readonly displayName?: string;
    readonly accountCredential?: string;
  }): Promise<{
    readonly state: 'active' | 'pending' | 'rejected' | 'expired';
    readonly self?: Identity;
    readonly membershipEpoch?: number;
    readonly joinRequest?: TandemJoinRequest;
    readonly decision?: {
      readonly requestId: string;
      readonly decision: 'approved' | 'rejected' | 'expired';
      readonly membershipEpoch: number;
    };
  }>;

  listPending(): Promise<readonly TandemJoinRequest[]>;

  approve(input: {
    readonly requestId?: string;
    readonly joinRequestId: string;
    readonly expectedEpoch: number;
    readonly allowedServices?: readonly string[];
  }): Promise<{
    readonly requestId: string;
    readonly decision: 'approved' | 'rejected' | 'expired';
    readonly membershipEpoch: number;
  }>;

  reject(input: {
    readonly requestId?: string;
    readonly joinRequestId: string;
    readonly expectedEpoch: number;
  }): Promise<{
    readonly requestId: string;
    readonly decision: 'approved' | 'rejected' | 'expired';
    readonly membershipEpoch: number;
  }>;

  claimDecision(input: { readonly joinRequestId: string }): Promise<{
    readonly state: 'active' | 'pending' | 'rejected' | 'expired';
    readonly self?: Identity;
    readonly membershipEpoch?: number;
  }>;

  cancelJoin(input: { readonly joinRequestId: string }): Promise<{
    readonly cancelled: true;
    readonly scope: 'local';
    readonly joinRequestId: string;
    readonly state: 'signed_out';
  }>;

  revoke(input: {
    readonly requestId?: string;
    readonly targetDeviceId: string;
    readonly expectedEpoch: number;
  }): Promise<{
    readonly membershipEpoch: number;
    readonly revokedDeviceId: string;
  }>;

  recover(input: {
    readonly requestId?: string;
    readonly accountId: string;
    readonly networkId: string;
    readonly accountRecoveryKey: string;
    readonly expectedEpoch: number;
    readonly displayName?: string;
  }): Promise<{
    readonly state: 'active';
    readonly self: Identity;
    readonly membershipEpoch: number;
  }>;

  signOut(input?: {
    readonly confirmRecoveryOrTransfer?: boolean;
  }): Promise<{ readonly signedOut: true }>;

  createLoginTicket(): Promise<{
    readonly ticket: string;
    readonly expiresAt: number;
    readonly issuerId: string;
  }>;

  redeemLoginTicket(input: {
    readonly ticket: string;
    readonly issuerId: string;
    readonly displayName?: string;
    readonly requestId?: string;
  }): Promise<{
    readonly state: 'active' | 'pending' | 'rejected' | 'expired';
    readonly accountId: string;
    readonly networkId: string;
    readonly self?: Identity;
    readonly membershipEpoch?: number;
    readonly joinRequest?: TandemJoinRequest;
    readonly decision?: {
      readonly requestId: string;
      readonly decision: 'approved' | 'rejected' | 'expired';
      readonly membershipEpoch: number;
    };
  }>;
}

export interface NetworkService {
  ready(): Promise<void>;
  status(): Promise<NetworkStatus>;
  readonly account: NetworkAccountService;
  getNetwork(): SwarmNetwork | null;
  requireNetwork(): SwarmNetwork;
  onIdentityChange(listener: (event: IdentityChangeEvent) => void): () => void;
  observe(listener: (event: NetworkObservationEvent) => void): () => void;
  getObservations(limit?: number): readonly NetworkObservationEvent[];
  updateAccessPolicy(patch: Partial<SwarmAccessPolicy>): void;
  getAccessPolicy(): SwarmAccessPolicy;
  /** Toggle relay transit in real time (blocks new relay opens/accepts and aborts active relay streams). */
  setRelayTransit(allowed: boolean): Promise<void>;
  getRelayTransit?(): boolean;
  handleHttp(request: Request): Promise<Response>;
  close(): Promise<void>;
}

const DEFAULT_PRELOAD_SERVICES: readonly string[] = [
  'catalog',
  'session',
  'workspace',
  'fleet',
  'config',
  'plugin',
  'provider',
  'models',
  'usage',
  'worker',
  'swarm.automation.source',
  'swarm.automation.worker',
  'folio',
  'desktop',
];

function sanitizeDecision(decision: TandemJoinDecision): {
  readonly requestId: string;
  readonly decision: 'approved' | 'rejected' | 'expired';
  readonly membershipEpoch: number;
} {
  // Never leak sealedGrant in public API responses
  return {
    requestId: decision.requestId,
    decision: decision.decision,
    membershipEpoch: decision.membershipEpoch,
  };
}

function noStoreJson(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function makeRequestId(prefix: string, explicit?: string): string {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  return `${prefix}_${crypto.randomUUID()}`;
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const ALLOWED_REDEEM_TICKET_KEYS = new Set(['ticket', 'issuerId', 'displayName', 'requestId']);
const ALLOWED_CANCEL_JOIN_KEYS = new Set(['joinRequestId']);

type ClaimDecisionOutcome = {
  readonly state: 'active' | 'pending' | 'rejected' | 'expired';
  readonly self?: Identity;
  readonly membershipEpoch?: number;
};

export function createNetworkService(
  args: CreateNetworkServiceArgs,
): NetworkService & { readonly getRelayTransit: () => boolean } {
  const appId = args.appId ?? 'yuri';
  const deviceName = args.deviceName ?? os.hostname();
  const now = args.now ?? (() => Date.now());
  const loader = args.sdkLoader ?? loadTandemSdk;
  const observationBus = createObservationBus({ now });

  let accessPolicy: SwarmAccessPolicy = normalizeAccessPolicy(args.accessPolicy);
  let relayTransitAllowed: boolean = args.policy?.allowRelay ?? true;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let initPromise: Promise<void> | null = null;
  let verifyMembershipPromise: Promise<void> | null = null;

  let sdkAvailable = false;
  let unavailableReason: SwarmNetworkErrorCode | undefined;
  let unavailableMessage: string | undefined;
  let abiVersion: { readonly major: number; readonly minor: number } | undefined;
  let capabilities: readonly TandemCapability[] = [];

  let sdkHandle: TandemNetworkHandle | null = null;
  let configuredIssuerId: string | null = null;
  let activeInstanceId = '';
  let deploymentProfile: { directoryUrl: string; issuerId: string } | undefined;
  let displayDirectoryUrl: string | undefined;
  let keyStore: TandemKeyStore | null = args.keyStore ?? null;
  let activeNetwork: InternalSwarmNetwork | null = null;
  let currentIdentity: Identity | null = null;
  let currentEpoch = 0;
  let currentGrant = '';
  let currentMembershipExpiresAt = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;
  let pendingSessionRestore = false;
  let directoryOffline = false;
  let recoveryPromise: Promise<boolean> | null = null;
  let accountState: AccountLifecycleState = 'unavailable';

  let pendingJoin: PersistedPendingJoin | null = null;
  let pendingClaimTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingClaimAttempts = 0;
  let pendingEpoch = 0;
  let pendingCancelInFlight = false;
  let cancelJoinQueue: Promise<void> = Promise.resolve();
  let inFlightClaim: {
    readonly requestId: string;
    readonly promise: Promise<ClaimDecisionOutcome>;
  } | null = null;
  let lastClaimedJoin: {
    readonly requestId: string;
    readonly self: Identity;
    readonly membershipEpoch: number;
  } | null = null;
  let lastResolvedJoinOutcome: {
    readonly requestId: string;
    readonly state: 'rejected' | 'expired';
  } | null = null;
  let localJoinCancelled = false;

  const identityListeners = new Set<(event: IdentityChangeEvent) => void>();

  function clearPendingClaimTimer(): void {
    if (pendingClaimTimer !== null) {
      clearTimeout(pendingClaimTimer);
      pendingClaimTimer = null;
    }
  }

  async function clearPendingJoinState(options: {
    readonly removePersisted: boolean;
    readonly removeUnauthenticatedSdkSession: boolean;
  }): Promise<void> {
    clearPendingClaimTimer();
    const prev = pendingJoin;
    pendingJoin = null;
    pendingClaimAttempts = 0;
    if (options.removePersisted && keyStore) {
      await deletePersistedPendingJoin(keyStore, {
        removeUnauthenticatedSdkSession: options.removeUnauthenticatedSdkSession,
        appId,
        issuerId: prev?.issuerId ?? configuredIssuerId ?? undefined,
        instanceId: activeInstanceId || undefined,
      });
    }
  }

  function schedulePendingClaim(delayOverrideMs?: number): void {
    if (closed || !sdkAvailable || !sdkHandle || !pendingJoin || activeNetwork !== null || pendingCancelInFlight) {
      return;
    }
    if (pendingClaimTimer !== null || inFlightClaim !== null) return;
    const baseMs = Math.max(20, args.policy?.pendingClaimIntervalMs ?? 1_500);
    const delayMs =
      delayOverrideMs !== undefined
        ? Math.max(0, delayOverrideMs)
        : Math.min(baseMs * 2 ** Math.min(pendingClaimAttempts, 3), Math.max(baseMs, 5_000));
    pendingClaimTimer = setTimeout(() => {
      pendingClaimTimer = null;
      if (closed || !pendingJoin || activeNetwork !== null || pendingCancelInFlight) return;
      const targetId = pendingJoin.requestId;
      void runClaim(targetId, 'background').catch(() => {
        // Transient claim errors keep pendingJoin persisted and retry with backoff.
      });
    }, delayMs);
    if (typeof pendingClaimTimer === 'object' && 'unref' in pendingClaimTimer && typeof pendingClaimTimer.unref === 'function') {
      pendingClaimTimer.unref();
    }
  }

  async function persistAndTrackPendingJoin(
    record: Omit<PersistedPendingJoin, 'version' | 'createdAt'>,
    immediateFirstClaim = false,
  ): Promise<void> {
    pendingEpoch += 1;
    clearPendingClaimTimer();
    lastClaimedJoin = null;
    lastResolvedJoinOutcome = null;
    localJoinCancelled = false;
    pendingClaimAttempts = 0;
    const next: PersistedPendingJoin = {
      version: 1,
      requestId: record.requestId.trim(),
      issuerId: record.issuerId.trim(),
      accountId: record.accountId.trim(),
      networkId: record.networkId.trim(),
      ...(record.displayName?.trim() ? { displayName: record.displayName.trim() } : {}),
      ...(record.expiresAt !== undefined && Number.isFinite(record.expiresAt) && record.expiresAt > 0
        ? { expiresAt: record.expiresAt }
        : {}),
      createdAt: now(),
    };
    pendingJoin = next;
    accountState = 'pending';
    if (keyStore && next.issuerId && next.accountId && next.networkId) {
      await writePersistedPendingJoin(
        keyStore,
        next,
        activeInstanceId ? { appId, instanceId: activeInstanceId } : undefined,
      ).catch(() => {});
    }
    schedulePendingClaim(immediateFirstClaim ? 0 : undefined);
  }

  function runClaim(
    joinRequestId: string,
    source: 'background' | 'explicit',
  ): Promise<ClaimDecisionOutcome> {
    if (closed) {
      return Promise.reject(new SwarmNetworkError({ code: 'closed', message: 'Swarm network service has been closed' }));
    }
    if (activeNetwork && currentIdentity && accountState === 'active' && lastClaimedJoin?.requestId === joinRequestId) {
      return Promise.resolve({
        state: 'active',
        self: currentIdentity,
        membershipEpoch: currentEpoch,
      });
    }
    if (lastResolvedJoinOutcome?.requestId === joinRequestId) {
      return Promise.resolve({ state: lastResolvedJoinOutcome.state });
    }
    if (pendingCancelInFlight || pendingJoin?.requestId !== joinRequestId) {
      return Promise.reject(new SwarmNetworkError({ code: 'not_found', message: 'No matching pending join request' }));
    }
    if (inFlightClaim && inFlightClaim.requestId === joinRequestId) {
      return inFlightClaim.promise;
    }

    const myEpoch = pendingEpoch;
    let flight: { readonly requestId: string; readonly promise: Promise<ClaimDecisionOutcome> } | null = null;
    const work: Promise<ClaimDecisionOutcome> = (async () => {
      const matchesCurrentPending = () => pendingJoin?.requestId === joinRequestId && myEpoch === pendingEpoch;
      try {
        const handle = await requireSdkHandle();
        if (closed || !matchesCurrentPending()) throw new SwarmNetworkError({ code: 'not_found', message: 'Join request no longer pending' });
        const res = await handle.account.claimDecision(joinRequestId);
        if (closed) {
          throw new SwarmNetworkError({ code: 'closed', message: 'Swarm network service has been closed' });
        }

        if (!matchesCurrentPending()) throw new SwarmNetworkError({ code: 'not_found', message: 'Join request no longer pending' });
        if (res.state === 'active' && res.membership && res.appInstanceGrant) {
          const alreadySameActive =
            activeNetwork !== null &&
            currentIdentity !== null &&
            currentIdentity.issuerId === res.membership.principal.issuerId &&
            currentIdentity.accountId === res.membership.principal.accountId &&
            currentIdentity.networkId === res.membership.principal.networkId &&
            currentIdentity.deviceId === res.membership.principal.deviceId &&
            currentIdentity.instanceId === res.membership.principal.instanceId;
          if (!alreadySameActive) {
            await activateMembership(res.membership, res.appInstanceGrant, 'signed_in');
          }
          lastClaimedJoin = {
            requestId: joinRequestId,
            self: res.membership.principal,
            membershipEpoch: res.membership.membershipEpoch,
          };
          lastResolvedJoinOutcome = null;
          localJoinCancelled = false;
          await clearPendingJoinState({
            removePersisted: true,
            removeUnauthenticatedSdkSession: false,
          });
          return {
            state: 'active',
            self: res.membership.principal,
            membershipEpoch: res.membership.membershipEpoch,
          };
        }

        if (res.state === 'rejected' || res.state === 'expired') {
          if (matchesCurrentPending() || (source === 'explicit' && !activeNetwork)) {
            if (matchesCurrentPending()) {
              await clearPendingJoinState({
                removePersisted: true,
                removeUnauthenticatedSdkSession: true,
              });
            }
            if (!activeNetwork) {
              accountState = res.state;
              lastResolvedJoinOutcome = { requestId: joinRequestId, state: res.state };
              localJoinCancelled = false;
            }
          }
          return { state: res.state };
        }

        // Still pending
        if (matchesCurrentPending() && !activeNetwork && !pendingCancelInFlight) {
          accountState = 'pending';
          pendingClaimAttempts = 0;
        } else if (source === 'explicit' && !activeNetwork && !pendingCancelInFlight) {
          accountState = 'pending';
        }
        return { state: 'pending' };
      } catch (error) {
        if (closed) {
          throw new SwarmNetworkError({ code: 'closed', message: 'Swarm network service has been closed' });
        }
        const rawCode = extractErrorCode(error);
        const mapped = normalizeSdkError(error);
        if (matchesCurrentPending() && !activeNetwork) {
          if (rawCode === 'not_found' || mapped.code === 'not_found' || mapped.code === 'membership_expired') {
            await clearPendingJoinState({
              removePersisted: true,
              removeUnauthenticatedSdkSession: true,
            });
            accountState = 'expired';
            lastResolvedJoinOutcome = { requestId: joinRequestId, state: 'expired' };
            localJoinCancelled = false;
            return { state: 'expired' };
          }
          if (mapped.code === 'rejected') {
            await clearPendingJoinState({
              removePersisted: true,
              removeUnauthenticatedSdkSession: true,
            });
            accountState = 'rejected';
            lastResolvedJoinOutcome = { requestId: joinRequestId, state: 'rejected' };
            localJoinCancelled = false;
            return { state: 'rejected' };
          }
          if (mapped.code === 'revoked') {
            await clearPendingJoinState({
              removePersisted: true,
              removeUnauthenticatedSdkSession: true,
            });
            await handleSelfRevoked();
            if (source === 'background') return { state: 'rejected' };
            throw mapped;
          }
          // Transient outage: keep pending join persisted and back off in background.
          pendingClaimAttempts += 1;
        }
        throw mapped;
      } finally {
        if (flight && inFlightClaim === flight) {
          inFlightClaim = null;
        }
        if (!closed && pendingJoin && activeNetwork === null && !pendingCancelInFlight) {
          schedulePendingClaim();
        }
      }
    })();

    flight = { requestId: joinRequestId, promise: work };
    inFlightClaim = flight;
    return work;
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  async function resolvePersistedGrant(): Promise<string> {
    if (currentGrant) return currentGrant;
    if (sdkHandle?.currentAppGrant) return sdkHandle.currentAppGrant;
    if (!keyStore) return '';
    try {
      const bytes = await keyStore.get('tandem.session.grant');
      return bytes ? new TextDecoder().decode(bytes) : '';
    } catch {
      return '';
    }
  }

  // A rejected session can still have both a cached SDK grant and a persisted grant.
  // Only an explicit login may replace it, after a fresh response from the directory.
  async function prepareLogin(): Promise<void> {
    const handle = sdkHandle;
    const store = keyStore;
    const issuer = configuredIssuerId;
    if (!handle || !store || !issuer || closed || activeNetwork || currentIdentity || pendingJoin ||
        pendingSessionRestore || directoryOffline || accountState !== 'signed_out' || !await resolvePersistedGrant()) return;
    const status = await handle.account.status();
    if (!status.available) throw new SwarmNetworkError({ code: 'unavailable', message: 'Directory unavailable' });
    if (status.connected || (status.reason !== 'denied' && status.reason !== 'unauthorized')) return;
    if (closed || sdkHandle !== handle || activeNetwork || currentIdentity || pendingJoin || pendingSessionRestore ||
        directoryOffline || accountState !== 'signed_out') return;

    // Reopen without the rejected session. Keep device keys, pending metadata and workspace files.
    sdkHandle = null;
    sdkAvailable = false;
    currentGrant = '';
    initPromise = (async () => {
      await handle.close();
      await store.delete('tandem.session.grant');
      await store.delete(sdkSessionKey(appId, issuer, activeInstanceId));
      await initialize();
    })();
    try {
      await initPromise;
    } catch (error) {
      initPromise = null;
      throw error;
    }
    await requireSdkHandle();
  }

  function scheduleReconnect(): void {
    if (closed || !sdkAvailable || !sdkHandle || (!pendingSessionRestore && !directoryOffline)) return;
    if (reconnectTimer !== null) return;
    const baseMs = Math.max(20, args.policy?.reconnectIntervalMs ?? 1_000);
    const delayMs = Math.min(baseMs * 2 ** Math.min(reconnectAttempts, 4), 10_000);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed) return;
      void attemptSessionRecovery();
    }, delayMs);
    if (typeof reconnectTimer === 'object' && 'unref' in reconnectTimer && typeof reconnectTimer.unref === 'function') {
      reconnectTimer.unref();
    }
  }

  function attemptSessionRecovery(existingStatus?: Awaited<ReturnType<TandemNetworkHandle['account']['status']>>): Promise<boolean> {
    if (recoveryPromise) return recoveryPromise;
    recoveryPromise = (async () => {
      if (closed || !sdkAvailable || !sdkHandle) return false;
      try {
        const sdkStatus = existingStatus ?? (await sdkHandle.account.status());
        if (closed) return false;

        if (!sdkStatus.available) {
          directoryOffline = true;
          scheduleReconnect();
          return false;
        }

        // Authority is reachable again!
        if (sdkStatus.reason === 'revoked' || (sdkStatus.self && isSelfRevokedInStatus(sdkStatus, sdkStatus.self.deviceId))) {
          pendingSessionRestore = false;
          directoryOffline = false;
          reconnectAttempts = 0;
          clearReconnectTimer();
          await handleSelfRevoked();
          return false;
        }

        if (sdkStatus.connected && sdkStatus.self) {
          const grant = await resolvePersistedGrant();
          if (!grant) {
            pendingSessionRestore = false;
            directoryOffline = false;
            reconnectAttempts = 0;
            clearReconnectTimer();
            return false;
          }

          if (activeNetwork && currentIdentity) {
            // Re-establish realtime sockets & refresh epoch after offlineDirect outage without tearing down activeNetwork
            try {
              const refreshed = await sdkHandle.join(currentIdentity.networkId, grant);
              activeNetwork.updateMembershipEpoch(refreshed.membershipEpoch, refreshed.expiresAt);
              scheduleExpiryTimer(refreshed.expiresAt);
              directoryOffline = false;
              pendingSessionRestore = false;
              reconnectAttempts = 0;
              clearReconnectTimer();
              return true;
            } catch (err) {
              const mapped = normalizeSdkError(err);
              if (mapped.code === 'revoked') {
                pendingSessionRestore = false;
                directoryOffline = false;
                clearReconnectTimer();
                await handleSelfRevoked();
                return false;
              }
              if (mapped.code === 'membership_expired') {
                pendingSessionRestore = false;
                directoryOffline = false;
                clearReconnectTimer();
                await handleSelfExpired();
                return false;
              }
              directoryOffline = true;
              scheduleReconnect();
              return false;
            }
          }

          try {
            await activateMembership(
              {
                principal: sdkStatus.self,
                membershipEpoch: sdkStatus.membershipEpoch,
                allowedServices: ['*'],
                issuedAt: now(),
                expiresAt: now() + 3_600_000,
              },
              grant,
              'restored',
            );
            pendingSessionRestore = false;
            directoryOffline = false;
            reconnectAttempts = 0;
            clearReconnectTimer();
            return true;
          } catch (restoreErr) {
            const mapped = normalizeSdkError(restoreErr);
            if (mapped.code === 'revoked') {
              pendingSessionRestore = false;
              directoryOffline = false;
              clearReconnectTimer();
              await handleSelfRevoked();
              return false;
            }
            if (mapped.code === 'membership_expired') {
              pendingSessionRestore = false;
              directoryOffline = false;
              clearReconnectTimer();
              await handleSelfExpired();
              return false;
            }
            // Transient error during join: preserve credentials and keep retrying
            directoryOffline = true;
            pendingSessionRestore = true;
            scheduleReconnect();
            return false;
          }
        }

        // Authority authoritatively reports signed out (not a transient outage)
        pendingSessionRestore = false;
        directoryOffline = false;
        reconnectAttempts = 0;
        clearReconnectTimer();
        if (!activeNetwork) {
          accountState = 'signed_out';
        }
        return false;
      } catch {
        directoryOffline = true;
        scheduleReconnect();
        return false;
      }
    })().finally(() => {
      recoveryPromise = null;
    });
    return recoveryPromise;
  }

  function clearExpiryTimer(): void {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  }

  function scheduleExpiryTimer(expiresAt: number): void {
    clearExpiryTimer();
    currentMembershipExpiresAt = expiresAt;
    if (!Number.isFinite(expiresAt) || expiresAt <= 0 || closed) return;

    const remainingMs = expiresAt - now();
    if (remainingMs <= 0) {
      void handleSelfExpired();
      return;
    }

    const MAX_TIMEOUT_MS = 2_147_483_647;
    const delay = Math.min(remainingMs, MAX_TIMEOUT_MS);
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (closed || !activeNetwork) return;
      if (now() >= currentMembershipExpiresAt) {
        void handleSelfExpired();
      } else {
        scheduleExpiryTimer(currentMembershipExpiresAt);
      }
    }, delay);
    if (typeof expiryTimer === 'object' && 'unref' in expiryTimer && typeof expiryTimer.unref === 'function') {
      expiryTimer.unref();
    }
  }

  function isSelfRevokedInStatus(
    sdkStatus: {
      readonly available: boolean;
      readonly connected: boolean;
      readonly reason?: string;
      readonly devices: readonly { readonly deviceId: string }[];
    },
    selfDeviceId: string,
  ): boolean {
    if (sdkStatus.reason === 'revoked') return true;
    // Failed account_status replies also carry an empty list. Only a successful
    // membership snapshot can establish that the current device is absent.
    if (sdkStatus.available && sdkStatus.connected && Array.isArray(sdkStatus.devices)) {
      return !sdkStatus.devices.some((d) => d.deviceId === selfDeviceId);
    }
    return false;
  }

  async function handleSelfRevoked(): Promise<void> {
    if (closed) return;
    clearReconnectTimer();
    clearPendingClaimTimer();
    pendingEpoch += 1;
    pendingJoin = null;
    lastClaimedJoin = null;
    lastResolvedJoinOutcome = null;
    localJoinCancelled = false;
    pendingSessionRestore = false;
    directoryOffline = false;
    if (accountState === 'revoked' && activeNetwork === null && currentIdentity === null) return;
    accountState = 'revoked';
    currentGrant = '';
    await deactivateNetwork('revoked');
    await keyStore?.clear?.();
  }

  async function handleSelfExpired(): Promise<void> {
    if (closed) return;
    clearReconnectTimer();
    clearPendingClaimTimer();
    pendingEpoch += 1;
    pendingJoin = null;
    lastClaimedJoin = null;
    lastResolvedJoinOutcome = null;
    localJoinCancelled = false;
    pendingSessionRestore = false;
    directoryOffline = false;
    if (accountState === 'expired' && activeNetwork === null && currentIdentity === null) return;
    accountState = 'expired';
    await deactivateNetwork('expired');
  }

  /**
   * Authoritatively re-verifies exact deviceId membership with the Tandem authority.
   * Never treats an unreachable coordinator (`available: false`) or a truncated `nodeAlias`
   * prefix as self-revocation, and never wipes credentials without authoritative confirmation.
   */
  function verifyMembershipAuthoritatively(): Promise<void> {
    if (verifyMembershipPromise) return verifyMembershipPromise;
    verifyMembershipPromise = (async () => {
      if (closed || !sdkHandle || !activeNetwork || !currentIdentity) return;
      const identity = currentIdentity;
      try {
        const authStatus = await sdkHandle.account.status();
        if (closed || !activeNetwork || currentIdentity?.deviceId !== identity.deviceId) return;

        // Coordinator unreachable: never assume self-revocation or wipe credentials
        if (!authStatus.available) return;

        if (isSelfRevokedInStatus(authStatus, identity.deviceId)) {
          await handleSelfRevoked();
          return;
        }

        // Compatibility with authenticated account_status returning denied/unauthorized for revoked devices:
        // confirm authoritatively via join() before revoking or clearing credentials.
        if (!authStatus.connected && (authStatus.reason === 'denied' || authStatus.reason === 'unauthorized')) {
          if (currentGrant) {
            try {
              await sdkHandle.join(identity.networkId, currentGrant);
            } catch (joinErr) {
              const mapped = normalizeSdkError(joinErr);
              if (mapped.code === 'revoked') {
                await handleSelfRevoked();
              } else if (mapped.code === 'membership_expired') {
                await handleSelfExpired();
              }
            }
          }
          return;
        }

        if (authStatus.connected) {
          // Self is authoritatively active: reconcile exact authorized peer device IDs & epoch
          const activeDeviceIds = new Set(authStatus.devices.map((d) => d.deviceId));
          activeNetwork.reconcileAuthorizedDevices(activeDeviceIds);
          if (authStatus.membershipEpoch > currentEpoch) {
            activeNetwork.updateMembershipEpoch(authStatus.membershipEpoch);
            emitIdentityChange(identity, 'epoch_changed', authStatus.membershipEpoch);
          }
        }
      } catch (err) {
        const mapped = normalizeSdkError(err);
        if (mapped.code === 'revoked') {
          await handleSelfRevoked();
        } else if (mapped.code === 'membership_expired') {
          await handleSelfExpired();
        }
      }
    })().finally(() => {
      verifyMembershipPromise = null;
    });
    return verifyMembershipPromise;
  }

  async function setRelayTransit(allowed: boolean): Promise<void> {
    relayTransitAllowed = Boolean(allowed);
    if (activeNetwork) {
      await activeNetwork.enforceRelayTransit(relayTransitAllowed);
      return;
    }
    if (sdkHandle) {
      if (typeof sdkHandle.setAllowRelay === 'function') {
        await sdkHandle.setAllowRelay(relayTransitAllowed);
      } else if (typeof sdkHandle.updatePolicy === 'function') {
        await sdkHandle.updatePolicy({ allowRelay: relayTransitAllowed });
      }
    }
  }

  function emitIdentityChange(
    nextIdentity: Identity | null,
    reason: IdentityChangeReason,
    epoch?: number,
  ): void {
    const previous = currentIdentity;
    currentIdentity = nextIdentity;
    if (epoch !== undefined) {
      currentEpoch = epoch;
    }
    if (closed && reason !== 'closed') return;

    const event: IdentityChangeEvent = {
      identity: nextIdentity,
      previous,
      ...(epoch !== undefined ? { membershipEpoch: epoch } : {}),
      reason,
      network: activeNetwork,
    };

    for (const listener of [...identityListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  async function deactivateNetwork(reason: IdentityChangeReason): Promise<void> {
    clearExpiryTimer();
    const prevNet = activeNetwork;
    activeNetwork = null;
    if (prevNet) {
      await prevNet.close().catch(() => {});
      observationBus.clear();
    }
    if (args.policy?.allowRelay === false && relayTransitAllowed) await setRelayTransit(false);
    if (currentIdentity !== null || reason === 'signed_out' || reason === 'revoked' || reason === 'expired') {
      emitIdentityChange(null, reason, currentEpoch);
    }
  }

  async function activateMembership(
    membership: TandemMembership,
    appInstanceGrant: string,
    reason: IdentityChangeReason,
  ): Promise<void> {
    if (!sdkHandle || closed) {
      throw new SwarmNetworkError({ code: 'closed', message: 'Network service is not open' });
    }
    // Bind application instance grant with SDK join() (T1: never rely on bare appId alone)
    if (args.policy?.allowRelay === false && relayTransitAllowed) await setRelayTransit(false);
    const verifiedMembership = await sdkHandle.join(membership.principal.networkId, appInstanceGrant);
    if (verifiedMembership.expiresAt <= now()) {
      accountState = 'expired';
      await deactivateNetwork('expired');
      throw new SwarmNetworkError({ code: 'membership_expired', message: 'Membership is already expired' });
    }

    if (keyStore && appInstanceGrant) {
      await Promise.resolve(keyStore.set('tandem.session.grant', new TextEncoder().encode(appInstanceGrant))).catch(() => {});
    }

    clearExpiryTimer();
    if (activeNetwork) {
      await activeNetwork.close().catch(() => {});
      activeNetwork = null;
      observationBus.clear();
    }

    activeNetwork = createSwarmNetworkAdapter({
      routingMode: args.policy?.routingMode,
      handle: sdkHandle,
      self: verifiedMembership.principal,
      membershipEpoch: verifiedMembership.membershipEpoch,
      membershipExpiresAt: verifiedMembership.expiresAt,
      callerGrant: appInstanceGrant,
      observationBus,
      getAccessPolicy: () => accessPolicy,
      getRelayTransit: () => relayTransitAllowed,
      onSetRelayTransit: (allowed) => setRelayTransit(allowed),
      authorizeInbound: args.authorizeInbound,
      preloadServices: args.policy?.preloadServices ?? DEFAULT_PRELOAD_SERVICES,
      onSelfRevoked: () => {
        void handleSelfRevoked();
      },
      onSelfExpired: () => {
        void handleSelfExpired();
      },
      onMembershipVerifyRequested: () => {
        void verifyMembershipAuthoritatively();
      },
      now,
    });
    currentGrant = appInstanceGrant;
    accountState = 'active';
    scheduleExpiryTimer(verifiedMembership.expiresAt);
    emitIdentityChange(verifiedMembership.principal, reason, verifiedMembership.membershipEpoch);
  }

  async function initialize(): Promise<void> {
    if (closed) return;

    // Enforce no-VPN policy before even loading SDK
    if ((args.policy as { useSystemVpn?: boolean } | undefined)?.useSystemVpn === true) {
      sdkAvailable = false;
      unavailableReason = 'vpn_prohibited';
      unavailableMessage = 'System VPN is prohibited in Yuri embedded network mode';
      accountState = 'unavailable';
      return;
    }

    const loaded = await loader({
      sdkModulePath: args.sdkModulePath,
      nativeLibraryPath: args.nativeLibraryPath,
    });

    if (!loaded.ok) {
      sdkAvailable = false;
      unavailableReason = loaded.reason;
      unavailableMessage = loaded.message;
      accountState = 'unavailable';
      return;
    }

    const validation = validateSdkDriver(loaded.driver, {
      useSystemVpn: (args.policy as { useSystemVpn?: boolean } | undefined)?.useSystemVpn,
    });
    if (!validation.ok) {
      sdkAvailable = false;
      unavailableReason = validation.reason;
      unavailableMessage = validation.message;
      accountState = 'unavailable';
      return;
    }

    abiVersion = validation.abiVersion;
    capabilities = validation.capabilities;

    let instanceId: string;
    try {
      instanceId = await ensurePersistentInstanceId(args.dataDir, appId, args.profile?.instanceId);
    } catch (error) {
      const failure = normalizeSdkError(error, 'keystore_corrupt');
      unavailableReason = failure.code;
      unavailableMessage = 'Cannot load the local Swarm instance identity';
      return;
    }
    if (!keyStore) {
      keyStore = createEncryptedFileKeyStore({
        dataDir: args.dataDir,
        appId,
        instanceId,
      });
    }

    const resolvedProfile = resolveDirectoryProfile({ profile: args.profile, dataDir: args.dataDir });
    if (!resolvedProfile.ok) {
      sdkAvailable = false;
      unavailableReason = resolvedProfile.reason;
      unavailableMessage = resolvedProfile.message;
      accountState = 'unavailable';
      return;
    }

    const { directoryUrl, issuerId } = resolvedProfile.profile;
    configuredIssuerId = issuerId;
    activeInstanceId = instanceId;
    // The directory selects the native link. Never expose URL query credentials in status.
    const directory = new URL(directoryUrl);
    displayDirectoryUrl = directory.origin + (directory.pathname === '/' ? '' : directory.pathname);
    deploymentProfile = directory.search ? undefined : { directoryUrl, issuerId };

    // Restore persisted pending join metadata before opening SDK so claimDecision has accountId after restart.
    let persistedPending = keyStore ? await readPersistedPendingJoin(keyStore) : null;
    if (persistedPending && persistedPending.issuerId !== issuerId) {
      if (keyStore) {
        await deletePersistedPendingJoin(keyStore, {
          removeUnauthenticatedSdkSession: true,
          appId,
          issuerId: persistedPending.issuerId,
          instanceId,
        });
      }
      persistedPending = null;
    }
    if (persistedPending && keyStore) {
      const existingGrant = await resolvePersistedGrant();
      if (!existingGrant) {
        await syncPendingSdkSessionIdentity(keyStore, {
          appId,
          issuerId,
          instanceId,
          accountId: persistedPending.accountId,
          networkId: persistedPending.networkId,
        }).catch(() => {});
      }
    }

    try {
      sdkHandle = await loaded.driver.open(
        appId,
        {
          directoryUrl,
          issuerId,
          instanceId,
          displayName: deviceName,
          nativeLibPath: args.nativeLibraryPath ?? loaded.nativeLibPath,
          directListenHost: args.profile?.directListenHost,
          enableDirectListen: args.profile?.enableDirectListen ?? true,
        },
        keyStore,
        {
          allowLocal: args.policy?.allowLocal ?? true,
          allowLan: args.policy?.allowLan ?? true,
          allowIpv6: args.policy?.allowIpv6 ?? true,
          allowUdp: args.policy?.allowUdp ?? true,
          allowRelay: relayTransitAllowed,
          routingMode: args.policy?.routingMode ?? 'observe',
          allowOfflineDirect: args.policy?.allowOfflineDirect ?? false,
          offlineGrantTtlMs: args.policy?.offlineGrantTtlMs,
          maxParallelProbes: args.policy?.maxParallelProbes,
          connectTimeoutMs: args.policy?.connectTimeoutMs,
          authorizeOpen: ({ principal, service }) => {
            if (accessPolicy.agentAccess === 'off') return false;
            if (accessPolicy.blockedDevices?.includes(principal.deviceId)) return false;
            if (accessPolicy.allowedServices && !accessPolicy.allowedServices.includes(service)) return false;
            return true;
          },
        },
      );
      if (typeof sdkHandle.capabilities === 'bigint') capabilities = parseCapabilities(sdkHandle.capabilities);
      sdkAvailable = true;
      unavailableReason = undefined;
      unavailableMessage = undefined;
      accountState = 'signed_out';

      // Check if persisted session is already active via SDK authoritative status()
      const initialStatus = await sdkHandle.account.status();
      if (!initialStatus.available) {
        // Directory is temporarily unreachable at boot: preserve persisted grant and arm auto-reconnect!
        const persistedGrant = await resolvePersistedGrant();
        if (persistedGrant) {
          currentGrant = persistedGrant;
          directoryOffline = true;
          pendingSessionRestore = true;
          accountState = 'offline';
          scheduleReconnect();
        }
      } else if (initialStatus.connected && initialStatus.self) {
        if (isSelfRevokedInStatus(initialStatus, initialStatus.self.deviceId)) {
          accountState = 'revoked';
          await keyStore?.clear?.();
        } else {
          const grant = await resolvePersistedGrant();
          if (grant) {
            try {
              await activateMembership(
                {
                  principal: initialStatus.self,
                  membershipEpoch: initialStatus.membershipEpoch,
                  allowedServices: ['*'],
                  issuedAt: now(),
                  expiresAt: now() + 3_600_000,
                },
                grant,
                'restored',
              );
            } catch (restoreError) {
              const mapped = normalizeSdkError(restoreError);
              if (mapped.code === 'revoked') {
                accountState = 'revoked';
                await keyStore?.clear?.();
              } else if (mapped.code === 'membership_expired') {
                accountState = 'expired';
              } else {
                // Transient join outage during startup: keep persisted grant and auto-reconnect
                currentGrant = grant;
                directoryOffline = true;
                pendingSessionRestore = true;
                accountState = 'offline';
                scheduleReconnect();
              }
            }
          }
        }
      } else if (initialStatus.reason === 'revoked') {
        accountState = 'revoked';
        await keyStore?.clear?.();
      }

      // Resume background auto-claim when a persisted pending join exists and this device is not yet active/revoked.
      if (persistedPending) {
        if (activeNetwork || pendingSessionRestore || accountState === 'offline') {
          await clearPendingJoinState({ removePersisted: true, removeUnauthenticatedSdkSession: false });
        } else if (accountState === 'revoked') {
          await clearPendingJoinState({ removePersisted: true, removeUnauthenticatedSdkSession: true });
        } else if (!closed) {
          pendingJoin = persistedPending;
          accountState = 'pending';
          localJoinCancelled = false;
          schedulePendingClaim(0);
        }
      }
    } catch (error) {
      const normalized = normalizeSdkError(error, 'sdk_unavailable');
      sdkAvailable = false;
      unavailableReason = normalized.code;
      unavailableMessage = normalized.message;
      accountState = 'unavailable';
    }
  }

  function ensureInitialized(): Promise<void> {
    if (!initPromise) {
      initPromise = initialize();
    }
    return initPromise;
  }

  async function requireSdkHandle(): Promise<TandemNetworkHandle> {
    await ensureInitialized();
    if (closed) {
      throw new SwarmNetworkError({ code: 'closed', message: 'Swarm network service has been closed' });
    }
    if (!sdkAvailable || !sdkHandle) {
      throw new SwarmNetworkError({
        code: unavailableReason ?? 'sdk_unavailable',
        message: unavailableMessage ?? 'Tandem embedded network SDK is unavailable',
      });
    }
    return sdkHandle;
  }

  async function status(): Promise<NetworkStatus> {
    await ensureInitialized();
    if (closed) {
      return {
        available: false,
        connected: false,
        devices: [],
        reason: 'closed',
        accountState: 'unavailable',
      };
    }
    if (!sdkAvailable || !sdkHandle) {
      return {
        available: false,
        connected: false,
        devices: [],
        reason: unavailableReason ?? 'sdk_unavailable',
        accountState: 'unavailable',
      };
    }

    try {
      const sdkStatus = await sdkHandle.account.status();

      // If directory just came back online while a persisted login was awaiting recovery, restore immediately!
      if (sdkStatus.available && (pendingSessionRestore || directoryOffline)) {
        await attemptSessionRecovery(sdkStatus);
      }

      if (activeNetwork && currentIdentity) {
        if (currentMembershipExpiresAt > 0 && now() >= currentMembershipExpiresAt) {
          await handleSelfExpired();
        } else if (isSelfRevokedInStatus(sdkStatus, currentIdentity.deviceId)) {
          await handleSelfRevoked();
        } else if (!sdkStatus.available) {
          // Transient directory outage: NEVER sign out or wipe credentials!
          directoryOffline = true;
          const offlineDirectAllowed = Boolean(args.policy?.allowOfflineDirect);
          if (!offlineDirectAllowed) {
            pendingSessionRestore = true;
            accountState = 'offline';
            await deactivateNetwork('offline');
          }
          scheduleReconnect();
        } else if (!sdkStatus.connected) {
          // Authoritative disconnect from reachable authority
          const reason = sdkStatus.reason === 'revoked' ? 'revoked' : 'signed_out';
          accountState = reason === 'revoked' ? 'revoked' : 'signed_out';
          pendingSessionRestore = false;
          directoryOffline = false;
          clearReconnectTimer();
          await deactivateNetwork(reason);
        }
      } else if (!sdkStatus.available && (pendingSessionRestore || (await resolvePersistedGrant()).length > 0)) {
        directoryOffline = true;
        pendingSessionRestore = true;
        accountState = 'offline';
        scheduleReconnect();
      }

      const isOfflineDirectActive = Boolean(
        args.policy?.allowOfflineDirect &&
          !sdkStatus.available &&
          activeNetwork &&
          currentIdentity &&
          (currentMembershipExpiresAt === 0 || now() < currentMembershipExpiresAt),
      );
      const isConnected = Boolean((sdkStatus.connected || isOfflineDirectActive) && activeNetwork && currentIdentity);

      let servicesByDevice = new Map<string, readonly string[]>();
      if (isConnected && activeNetwork) {
        await activeNetwork.refreshWatchedServices().catch(() => {});
        servicesByDevice = activeNetwork.listServicesByDevice();
      }

      const devices: SwarmDeviceSummary[] = isConnected
        ? sdkStatus.devices.map((d) => {
            const mergedServices = new Set<string>(d.services);
            const fromDirectory = servicesByDevice.get(d.deviceId);
            if (fromDirectory) {
              for (const svc of fromDirectory) mergedServices.add(svc);
            }
            return {
              deviceId: d.deviceId,
              name: d.name,
              online: d.online,
              services: [...mergedServices].sort(),
              ...(d.role ? { role: d.role } : {}),
              ...(d.pending !== undefined ? { pending: d.pending } : {}),
            };
          })
        : [];

      const reason = isConnected
        ? isOfflineDirectActive
          ? 'offline_direct'
          : undefined
        : accountState === 'offline' || (!sdkStatus.available && pendingSessionRestore)
          ? 'directory_offline'
          : accountState === 'pending'
            ? 'pending_approval'
            : accountState === 'rejected'
              ? 'rejected'
              : accountState === 'revoked'
                ? 'revoked'
                : accountState === 'expired'
                  ? 'membership_expired'
                  : localJoinCancelled && accountState === 'signed_out'
                    ? 'not_signed_in'
                    : sdkStatus.reason ?? 'not_signed_in';

      const activePendingJoinRequestId =
        !isConnected && accountState === 'pending' && pendingJoin ? pendingJoin.requestId : undefined;
      let relay: TandemRelayStatus | undefined;
      if (isConnected && activeNetwork) {
        try {
          relay = sdkHandle?.relayStatus?.();
        } catch {
          // Relay counters are optional and cannot invalidate verified account state.
        }
      }

      return {
        available: true,
        connected: isConnected,
        ...(isConnected && currentIdentity ? { self: currentIdentity, directoryUrl: displayDirectoryUrl } : {}),
        ...(relay && { relay: {
          allowRelay: relay.allowRelay, serveRelay: relay.serveRelay, available: relay.available,
          ...(relay.reason && /^[a-z_]{1,48}$/.test(relay.reason) ? { reason: relay.reason } : {}),
          activeFlows: relay.activeFlows, wireBytesTx: relay.wireBytesTx, wireBytesRx: relay.wireBytesRx,
        } }),
        devices,
        ...(reason ? { reason } : {}),
        accountState,
        ...(activePendingJoinRequestId ? { pendingJoinRequestId: activePendingJoinRequestId } : {}),
        membershipEpoch: sdkStatus.membershipEpoch,
        ...(sdkStatus.pendingCount !== undefined ? { pendingCount: sdkStatus.pendingCount } : {}),
        ...(abiVersion ? { abiVersion } : {}),
        capabilities,
      };
    } catch (error) {
      const normalized = normalizeSdkError(error, 'protocol_error');
      const activePendingJoinRequestId =
        accountState === 'pending' && pendingJoin ? pendingJoin.requestId : undefined;
      return {
        available: sdkAvailable,
        connected: false,
        devices: [],
        reason: normalized.code,
        accountState,
        ...(activePendingJoinRequestId ? { pendingJoinRequestId: activePendingJoinRequestId } : {}),
      };
    }
  }

  const account: NetworkAccountService = {
    async register(input) {
      if (!input.accountId || typeof input.accountId !== 'string') {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'accountId is required' });
      }
      const handle = await requireSdkHandle();
      try {
        const res = await handle.account.register({
          requestId: makeRequestId('reg', input.requestId),
          accountId: input.accountId.trim(),
          displayName: input.displayName ?? deviceName,
        });
        pendingEpoch += 1;
        lastClaimedJoin = null;
        lastResolvedJoinOutcome = null;
        localJoinCancelled = false;
        await clearPendingJoinState({ removePersisted: true, removeUnauthenticatedSdkSession: false });
        await activateMembership(res.membership, res.appInstanceGrant, 'registered');
        return {
          state: 'active',
          self: res.membership.principal,
          membershipEpoch: res.membership.membershipEpoch,
          networkId: res.networkId,
          accountRecoveryKey: res.accountRecoveryKey,
        };
      } catch (error) {
        throw normalizeSdkError(error);
      }
    },

    async signIn(input) {
      if (!input.accountId || !input.networkId) {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'accountId and networkId are required' });
      }
      const handle = await requireSdkHandle();
      const requestId = makeRequestId('signin', input.requestId);
      const trimmedAccountId = input.accountId.trim();
      const trimmedNetworkId = input.networkId.trim();
      const resolvedDisplayName = input.displayName ?? deviceName;
      try {
        const res = await handle.account.signIn({
          requestId,
          accountId: trimmedAccountId,
          networkId: trimmedNetworkId,
          displayName: resolvedDisplayName,
          accountCredential: input.accountCredential,
        });

        if (res.state === 'active' && res.membership && res.appInstanceGrant) {
          pendingEpoch += 1;
          lastClaimedJoin = null;
          lastResolvedJoinOutcome = null;
          localJoinCancelled = false;
          await clearPendingJoinState({ removePersisted: true, removeUnauthenticatedSdkSession: false });
          await activateMembership(res.membership, res.appInstanceGrant, 'signed_in');
          return {
            state: 'active',
            self: res.membership.principal,
            membershipEpoch: res.membership.membershipEpoch,
            ...(res.decision ? { decision: sanitizeDecision(res.decision) } : {}),
          };
        }

        // Pending / rejected / expired MUST NOT expose an active Network
        await deactivateNetwork(res.state === 'expired' ? 'expired' : 'signed_out');
        if (res.state === 'pending') {
          const joinReqId = res.joinRequest?.requestId?.trim() || requestId;
          await persistAndTrackPendingJoin({
            requestId: joinReqId,
            issuerId: configuredIssuerId ?? '',
            accountId: trimmedAccountId,
            networkId: res.joinRequest?.networkId?.trim() || trimmedNetworkId,
            displayName: res.joinRequest?.displayName ?? resolvedDisplayName,
            expiresAt: res.joinRequest?.expiresAt,
          });
        } else {
          pendingEpoch += 1;
          lastClaimedJoin = null;
          lastResolvedJoinOutcome = null;
          localJoinCancelled = false;
          await clearPendingJoinState({ removePersisted: true, removeUnauthenticatedSdkSession: true });
          accountState = res.state;
        }
        return {
          state: res.state,
          ...(res.joinRequest ? { joinRequest: res.joinRequest } : {}),
          ...(res.decision ? { decision: sanitizeDecision(res.decision) } : {}),
        };
      } catch (error) {
        throw normalizeSdkError(error);
      }
    },

    async listPending() {
      const handle = await requireSdkHandle();
      if (!activeNetwork) {
        throw new SwarmNetworkError({ code: 'not_signed_in', message: 'Sign in before listing pending join requests' });
      }
      try {
        return await handle.account.listPending();
      } catch (error) {
        throw normalizeSdkError(error);
      }
    },

    async approve(input) {
      if (!input.joinRequestId || typeof input.expectedEpoch !== 'number') {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'joinRequestId and expectedEpoch are required' });
      }
      const handle = await requireSdkHandle();
      if (!activeNetwork) {
        throw new SwarmNetworkError({ code: 'not_signed_in', message: 'Sign in before approving devices' });
      }
      try {
        const decision = await handle.account.approve({
          requestId: makeRequestId('approve', input.requestId),
          joinRequestId: input.joinRequestId,
          expectedEpoch: input.expectedEpoch,
          allowedServices: input.allowedServices,
        });
        activeNetwork.updateMembershipEpoch(decision.membershipEpoch);
        if (currentIdentity) {
          emitIdentityChange(currentIdentity, 'epoch_changed', decision.membershipEpoch);
        }
        return sanitizeDecision(decision);
      } catch (error) {
        throw normalizeSdkError(error);
      }
    },

    async reject(input) {
      if (!input.joinRequestId || typeof input.expectedEpoch !== 'number') {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'joinRequestId and expectedEpoch are required' });
      }
      const handle = await requireSdkHandle();
      if (!activeNetwork) {
        throw new SwarmNetworkError({ code: 'not_signed_in', message: 'Sign in before rejecting devices' });
      }
      try {
        const decision = await handle.account.reject({
          requestId: makeRequestId('reject', input.requestId),
          joinRequestId: input.joinRequestId,
          expectedEpoch: input.expectedEpoch,
        });
        return sanitizeDecision(decision);
      } catch (error) {
        throw normalizeSdkError(error);
      }
    },

    async claimDecision(input) {
      if (!input || typeof input.joinRequestId !== 'string' || !input.joinRequestId.trim()) {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'joinRequestId is required' });
      }
      await requireSdkHandle();
      return await runClaim(input.joinRequestId.trim(), 'explicit');
    },

    async cancelJoin(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'Request body must be a JSON object' });
      }
      for (const key of Object.keys(input)) {
        if (!ALLOWED_CANCEL_JOIN_KEYS.has(key)) {
          throw new SwarmNetworkError({
            code: 'invalid_argument',
            message: `Unsupported field for cancelJoin: ${key}`,
          });
        }
      }
      if (typeof input.joinRequestId !== 'string' || !input.joinRequestId.trim()) {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'joinRequestId is required' });
      }
      const targetId = input.joinRequestId.trim();
      await requireSdkHandle();

      const executeCancel = async () => {
        if (closed) {
          throw new SwarmNetworkError({ code: 'closed', message: 'Swarm network service has been closed' });
        }
        pendingCancelInFlight = true;
        clearPendingClaimTimer();
        try {
          // Wait for any in-flight claim to settle so a concurrent approval is never misreported as cancelled.
          while (inFlightClaim) {
            await inFlightClaim.promise.catch(() => {});
          }
          if (closed) {
            throw new SwarmNetworkError({ code: 'closed', message: 'Swarm network service has been closed' });
          }

          // Never sign out or disturb an already-enrolled/active device.
          if (
            activeNetwork !== null ||
            currentIdentity !== null ||
            accountState === 'active' ||
            accountState === 'offline' ||
            pendingSessionRestore ||
            directoryOffline ||
            (await resolvePersistedGrant()).length > 0
          ) {
            throw new SwarmNetworkError({
              code: 'already_signed_in',
              message: 'Device is already signed in; cannot cancel join request',
            });
          }

          if (!pendingJoin || pendingJoin.requestId !== targetId) {
            throw new SwarmNetworkError({
              code: 'not_found',
              message: 'No matching pending join request to cancel',
            });
          }

          // Tandem SDK has no remote withdrawal op; explicitly abandon local claim and restore signed_out.
          pendingEpoch += 1;
          await clearPendingJoinState({
            removePersisted: true,
            removeUnauthenticatedSdkSession: true,
          });
          lastClaimedJoin = null;
          lastResolvedJoinOutcome = null;
          localJoinCancelled = true;
          accountState = 'signed_out';
          return {
            cancelled: true as const,
            scope: 'local' as const,
            joinRequestId: targetId,
            state: 'signed_out' as const,
          };
        } finally {
          pendingCancelInFlight = false;
          if (!closed && pendingJoin && activeNetwork === null) {
            schedulePendingClaim();
          }
        }
      };

      const prev = cancelJoinQueue;
      let release!: () => void;
      cancelJoinQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await executeCancel();
      } finally {
        release();
      }
    },

    async revoke(input) {
      if (!input.targetDeviceId || typeof input.expectedEpoch !== 'number') {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'targetDeviceId and expectedEpoch are required' });
      }
      const handle = await requireSdkHandle();
      if (!activeNetwork) {
        throw new SwarmNetworkError({ code: 'not_signed_in', message: 'Sign in before revoking devices' });
      }
      try {
        const res = await handle.account.revoke({
          requestId: makeRequestId('revoke', input.requestId),
          targetDeviceId: input.targetDeviceId,
          expectedEpoch: input.expectedEpoch,
        });
        activeNetwork.updateMembershipEpoch(res.membershipEpoch);
        activeNetwork.handleDeviceRevoked(res.revokedDeviceId);

        if (currentIdentity && res.revokedDeviceId === currentIdentity.deviceId) {
          accountState = 'revoked';
          await deactivateNetwork('revoked');
          await keyStore?.clear?.();
        } else if (currentIdentity) {
          emitIdentityChange(currentIdentity, 'epoch_changed', res.membershipEpoch);
        }
        return res;
      } catch (error) {
        throw normalizeSdkError(error);
      }
    },

    async recover(input) {
      if (!input.accountId || !input.networkId || !input.accountRecoveryKey || typeof input.expectedEpoch !== 'number') {
        throw new SwarmNetworkError({
          code: 'invalid_argument',
          message: 'accountId, networkId, accountRecoveryKey, and expectedEpoch are required',
        });
      }
      const handle = await requireSdkHandle();
      try {
        const res = await handle.account.recover({
          requestId: makeRequestId('recover', input.requestId),
          accountId: input.accountId.trim(),
          networkId: input.networkId.trim(),
          accountRecoveryKey: input.accountRecoveryKey,
          expectedEpoch: input.expectedEpoch,
          displayName: input.displayName ?? deviceName,
        });
        pendingEpoch += 1;
        lastClaimedJoin = null;
        lastResolvedJoinOutcome = null;
        localJoinCancelled = false;
        await clearPendingJoinState({ removePersisted: true, removeUnauthenticatedSdkSession: false });
        await activateMembership(res.membership, res.appInstanceGrant, 'recovered');
        return {
          state: 'active',
          self: res.membership.principal,
          membershipEpoch: res.membership.membershipEpoch,
        };
      } catch (error) {
        throw normalizeSdkError(error);
      }
    },

    async signOut(input) {
      const handle = await requireSdkHandle();
      try {
        await handle.account.signOut({
          confirmRecoveryOrTransfer: input?.confirmRecoveryOrTransfer,
        });
      } catch (error) {
        throw normalizeSdkError(error);
      }

      // Close offers, streams, subscriptions and purge sensitive keystore entries (T1)
      clearReconnectTimer();
      clearPendingClaimTimer();
      pendingEpoch += 1;
      pendingJoin = null;
      lastClaimedJoin = null;
      lastResolvedJoinOutcome = null;
      localJoinCancelled = false;
      pendingSessionRestore = false;
      directoryOffline = false;
      currentGrant = '';
      accountState = 'signed_out';
      await deactivateNetwork('signed_out');
      await keyStore?.clear?.();
      return { signedOut: true };
    },

    async createLoginTicket() {
      const handle = await requireSdkHandle();
      if (!activeNetwork || !currentIdentity || accountState !== 'active') {
        throw new SwarmNetworkError({
          code: 'not_signed_in',
          message: 'Sign in before creating a login ticket',
        });
      }
      const issuerId = currentIdentity.issuerId || configuredIssuerId || '';
      if (!HEX64_RE.test(issuerId)) {
        throw new SwarmNetworkError({
          code: 'invalid_profile',
          message: 'Configured directory issuerId is invalid',
        });
      }
      if (configuredIssuerId && currentIdentity.issuerId && configuredIssuerId !== currentIdentity.issuerId) {
        throw new SwarmNetworkError({
          code: 'issuer_mismatch',
          message: 'Active identity issuer does not match the configured directory issuer',
        });
      }
      if (typeof handle.account.createLoginTicket !== 'function') {
        throw new SwarmNetworkError({
          code: 'unsupported',
          message: 'Loaded Tandem SDK does not support login tickets',
        });
      }
      try {
        const res = await handle.account.createLoginTicket();
        if (
          !res ||
          typeof res.ticket !== 'string' ||
          !HEX64_RE.test(res.ticket) ||
          typeof res.expiresAt !== 'number' ||
          !Number.isSafeInteger(res.expiresAt) ||
          res.expiresAt <= 0
        ) {
          throw new SwarmNetworkError({
            code: 'protocol_error',
            message: 'Directory returned an invalid login ticket response',
          });
        }
        return {
          ticket: res.ticket,
          expiresAt: res.expiresAt,
          issuerId,
        };
      } catch (error) {
        const normalized = normalizeLoginTicketError(error);
        if (normalized.code === 'revoked') {
          await handleSelfRevoked();
        }
        throw normalized;
      }
    },

    async redeemLoginTicket(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new SwarmNetworkError({
          code: 'invalid_argument',
          message: 'Request body must be a JSON object',
        });
      }
      for (const key of Object.keys(input)) {
        if (!ALLOWED_REDEEM_TICKET_KEYS.has(key)) {
          throw new SwarmNetworkError({
            code: 'invalid_argument',
            message: `Unsupported field for redeemLoginTicket: ${key}`,
          });
        }
      }
      if (typeof input.ticket !== 'string' || !HEX64_RE.test(input.ticket)) {
        throw new SwarmNetworkError({
          code: 'invalid_argument',
          message: 'ticket must be a 64-character lowercase hex string',
        });
      }
      if (typeof input.issuerId !== 'string' || !HEX64_RE.test(input.issuerId)) {
        throw new SwarmNetworkError({
          code: 'invalid_argument',
          message: 'issuerId must be a 64-character lowercase hex string',
        });
      }
      if (input.displayName !== undefined && typeof input.displayName !== 'string') {
        throw new SwarmNetworkError({
          code: 'invalid_argument',
          message: 'displayName must be a string',
        });
      }
      if (input.requestId !== undefined && typeof input.requestId !== 'string') {
        throw new SwarmNetworkError({
          code: 'invalid_argument',
          message: 'requestId must be a string',
        });
      }

      await requireSdkHandle();

      // Verify issuerId BEFORE submitting the ticket to the directory or SDK.
      if (!configuredIssuerId || !HEX64_RE.test(configuredIssuerId)) {
        throw new SwarmNetworkError({
          code: 'profile_unconfigured',
          message: 'Tandem directory issuer is not configured',
        });
      }
      if (input.issuerId !== configuredIssuerId) {
        throw new SwarmNetworkError({
          code: 'issuer_mismatch',
          message: 'Login ticket issuer does not match the configured directory issuer',
        });
      }

      await prepareLogin();
      const handle = await requireSdkHandle();
      // Refuse implicit account switching BEFORE submitting the ticket to the SDK.
      if (
        activeNetwork !== null ||
        currentIdentity !== null ||
        accountState === 'active' ||
        accountState === 'offline' ||
        pendingSessionRestore ||
        directoryOffline ||
        (await resolvePersistedGrant()).length > 0
      ) {
        throw new SwarmNetworkError({
          code: 'already_signed_in',
          message: 'Already signed in; sign out before redeeming a login ticket',
        });
      }

      if (typeof handle.account.redeemLoginTicket !== 'function') {
        throw new SwarmNetworkError({
          code: 'unsupported',
          message: 'Loaded Tandem SDK does not support login tickets',
        });
      }

      const reqId = makeRequestId('ticket', input.requestId);
      const resolvedDisplayName = input.displayName?.trim() || deviceName;
      try {
        const res = await handle.account.redeemLoginTicket({
          ticket: input.ticket,
          requestId: reqId,
          displayName: resolvedDisplayName,
        });

        // Defense in depth: ticket redemption may only initiate a pending join request.
        if (res.state === 'active' || res.membership || res.appInstanceGrant) {
          throw new SwarmNetworkError({
            code: 'protocol_error',
            message: 'Login ticket redemption must remain pending approval',
          });
        }
        if (
          typeof res.accountId !== 'string' ||
          !res.accountId.trim() ||
          typeof res.networkId !== 'string' ||
          !res.networkId.trim()
        ) {
          throw new SwarmNetworkError({
            code: 'protocol_error',
            message: 'Directory returned missing accountId or networkId for login ticket',
          });
        }

        if (res.state === 'pending') {
          const joinReqId = res.joinRequest?.requestId?.trim() || reqId;
          await persistAndTrackPendingJoin({
            requestId: joinReqId,
            issuerId: configuredIssuerId,
            accountId: res.accountId.trim(),
            networkId: res.networkId.trim(),
            displayName: res.joinRequest?.displayName ?? resolvedDisplayName,
            expiresAt: res.joinRequest?.expiresAt,
          });
        } else {
          pendingEpoch += 1;
          lastClaimedJoin = null;
          lastResolvedJoinOutcome = null;
          localJoinCancelled = false;
          await clearPendingJoinState({ removePersisted: true, removeUnauthenticatedSdkSession: true });
          accountState = res.state;
        }
        return {
          state: res.state,
          accountId: res.accountId,
          networkId: res.networkId,
          ...(res.joinRequest ? { joinRequest: res.joinRequest } : {}),
          ...(res.decision ? { decision: sanitizeDecision(res.decision) } : {}),
        };
      } catch (error) {
        throw normalizeLoginTicketError(error, { secretTicket: input.ticket });
      }
    },
  };

  function getNetwork(): SwarmNetwork | null {
    if (closed || !activeNetwork || accountState !== 'active') return null;
    return activeNetwork;
  }

  function requireNetwork(): SwarmNetwork {
    const net = getNetwork();
    if (net) return net;
    if (closed) {
      throw new SwarmNetworkError({ code: 'closed', message: 'Swarm network service is closed' });
    }
    if (!sdkAvailable) {
      throw new SwarmNetworkError({
        code: unavailableReason ?? 'sdk_unavailable',
        message: unavailableMessage ?? 'Tandem embedded network SDK is unavailable',
      });
    }
    const code: SwarmNetworkErrorCode =
      accountState === 'pending'
        ? 'pending_approval'
        : accountState === 'revoked'
          ? 'revoked'
          : accountState === 'expired'
            ? 'membership_expired'
            : accountState === 'rejected'
              ? 'rejected'
              : 'not_signed_in';
    throw new SwarmNetworkError({
      code,
      message: `Swarm network is not active (${code})`,
    });
  }

  async function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
    const text = await request.text();
    if (!text.trim()) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SwarmNetworkError({ code: 'invalid_argument', message: 'Request body must be a JSON object' });
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (isSwarmNetworkError(error)) throw error;
      throw new SwarmNetworkError({ code: 'invalid_argument', message: 'Invalid JSON request body', cause: error });
    }
  }

  let enrolling = false;
  async function enroll(input: Record<string, unknown>, trial: boolean) {
    const permitted = trial ? ['trial', 'directoryUrl'] : ['directoryUrl', 'issuerId', 'accountId', 'networkId'];
    if (Object.keys(input).some(key => !permitted.includes(key)) || (!trial &&
        (typeof input.issuerId !== 'string' || !/^[a-f0-9]{64}$/.test(input.issuerId) ||
        typeof input.accountId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.accountId) ||
        typeof input.networkId !== 'string' || !/^net-[a-f0-9]{32}$/.test(input.networkId)))) {
      throw new SwarmNetworkError({ code: 'invalid_argument', message: 'Invalid enrollment' });
    }
    enrolling = true;
    let rollback: (() => void) | undefined;
    try {
      await ensureInitialized();
      if (closed || currentIdentity || activeNetwork || pendingSessionRestore || directoryOffline || accountState === 'pending') {
        throw new SwarmNetworkError({ code: 'already_signed_in', message: 'Enrollment requires a signed-out device' });
      }
      const expected = trial ? undefined : input.issuerId as string;
      const url = !trial && input.directoryUrl === undefined && displayDirectoryUrl
        ? displayDirectoryUrl : enrollmentUrl(input.directoryUrl ?? trialDirectory);
      const switching = sdkAvailable && url !== displayDirectoryUrl;
      let previous: Parameters<typeof pinDirectory>[2];
      if (switching) {
        const saved = resolveDirectoryProfile({ profile: args.profile, dataDir: args.dataDir });
        // Older desktop trials wrote an unmarked compact profile. pinDirectory also checks
        // the exact original bytes, excluding installer profiles with a trailing newline.
        const legacyTrial = saved.ok && saved.profile.source === 'deployment' && displayDirectoryUrl === trialDirectory &&
          process.env.YURI_NSH_DESKTOP_APP_DATA === args.dataDir;
        if (!saved.ok || (saved.profile.source !== 'enrollment' && !legacyTrial) || !deploymentProfile ||
            saved.profile.directoryUrl !== displayDirectoryUrl || saved.profile.issuerId !== configuredIssuerId) {
          throw new SwarmNetworkError({ code: 'invalid_profile', message: 'Directory does not match configured issuer' });
        }
        previous = legacyTrial ? deploymentProfile : { ...deploymentProfile, enrolled: true };
        await prepareLogin();
        if (accountState !== 'signed_out' || pendingJoin || await resolvePersistedGrant()) {
          throw new SwarmNetworkError({ code: 'already_signed_in', message: 'Enrollment requires a signed-out device' });
        }
      }
      if (switching || (!sdkAvailable && unavailableReason === 'profile_unconfigured')) {
        const profile = await discoverDirectory(url, expected);
        if (closed) throw new SwarmNetworkError({ code: 'closed', message: 'Network closed' });
        rollback = pinDirectory(args.dataDir, profile, previous);
        const previousHandle = sdkHandle;
        sdkHandle = null;
        sdkAvailable = false;
        initPromise = (async () => {
          await previousHandle?.close();
          await initialize();
        })();
        await initPromise;
        if (!sdkAvailable || configuredIssuerId !== profile.issuerId || displayDirectoryUrl !== url) {
          throw new SwarmNetworkError({ code: 'invalid_profile', message: 'Unable to pin Tandem directory' });
        }
      }
      if ((expected && configuredIssuerId !== expected) || (input.directoryUrl !== undefined && enrollmentUrl(input.directoryUrl) !== displayDirectoryUrl) ||
          (trial && (!deploymentProfile || enrollmentUrl(deploymentProfile.directoryUrl) !== displayDirectoryUrl))) {
        throw new SwarmNetworkError({ code: 'invalid_profile', message: 'Directory does not match configured issuer' });
      }
      await prepareLogin();
      if (closed || currentIdentity || activeNetwork || pendingSessionRestore || directoryOffline || pendingJoin || await resolvePersistedGrant()) {
        throw new SwarmNetworkError({ code: 'already_signed_in', message: 'Enrollment requires a signed-out device' });
      }
      const result = trial
        ? await account.register({ accountId: `yuri-${crypto.randomUUID()}` })
        : await account.signIn({ accountId: input.accountId as string, networkId: input.networkId as string });
      if (result.state === 'active' || result.state === 'pending') rollback = undefined;
      return noStoreJson({ ...result, directoryUrl: displayDirectoryUrl });
    } finally {
      try {
        if (rollback && !activeNetwork && !pendingJoin && !await resolvePersistedGrant()) {
          await sdkHandle?.close().catch(() => {});
          sdkHandle = null;
          configuredIssuerId = null;
          deploymentProfile = displayDirectoryUrl = undefined;
          sdkAvailable = false;
          unavailableReason = 'profile_unconfigured';
          accountState = 'unavailable';
          rollback();
          initPromise = initialize();
          await initPromise;
        }
      } finally { enrolling = false; }
    }
  }

  async function handleHttp(request: Request): Promise<Response> {
    const url = new URL(request.url, 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '');
    const method = request.method.toUpperCase();

    try {
      if (method === 'GET' && pathname.endsWith('/swarm/status')) {
        return noStoreJson(await status(), 200);
      }
      if (method === 'GET' && pathname.endsWith('/swarm/account/pending')) {
        return noStoreJson({ requests: await account.listPending() }, 200);
      }
      if (method === 'GET' && pathname.endsWith('/swarm/account/deploymentProfile')) {
        if (!deploymentProfile || !getNetwork()) return noStoreJson({ code: 'profile_unavailable' }, 409);
        return noStoreJson(deploymentProfile, 200);
      }
      if (method === 'POST') {
        const match = pathname.match(/\/swarm\/account\/([A-Za-z]+)$/);
        if (match) {
          const action = match[1]!;
          const payload = await parseJsonBody(request);
          if (enrolling) throw new SwarmNetworkError({ code: 'unavailable', message: 'Enrollment in progress' });
          if ((action === 'register' && payload.trial === true) || (action === 'signIn' && ('issuerId' in payload || 'directoryUrl' in payload))) {
            if (url.search) throw new SwarmNetworkError({ code: 'invalid_argument', message: 'Enrollment does not accept query parameters' });
            return await enroll(payload, action === 'register');
          }
          switch (action) {
            case 'register':
              return noStoreJson(await account.register(payload as Parameters<NetworkAccountService['register']>[0]));
            case 'signIn':
              return noStoreJson(await account.signIn(payload as Parameters<NetworkAccountService['signIn']>[0]));
            case 'approve':
              return noStoreJson(await account.approve(payload as Parameters<NetworkAccountService['approve']>[0]));
            case 'reject':
              return noStoreJson(await account.reject(payload as Parameters<NetworkAccountService['reject']>[0]));
            case 'claimDecision':
              return noStoreJson(await account.claimDecision(payload as Parameters<NetworkAccountService['claimDecision']>[0]));
            case 'cancelJoin':
              return noStoreJson(await account.cancelJoin(payload as Parameters<NetworkAccountService['cancelJoin']>[0]));
            case 'revoke':
              return noStoreJson(await account.revoke(payload as Parameters<NetworkAccountService['revoke']>[0]));
            case 'recover':
              return noStoreJson(await account.recover(payload as Parameters<NetworkAccountService['recover']>[0]));
            case 'signOut':
              return noStoreJson(await account.signOut(payload as Parameters<NetworkAccountService['signOut']>[0]));
            case 'createLoginTicket': {
              if (url.search !== '') {
                throw new SwarmNetworkError({
                  code: 'invalid_argument',
                  message: 'Query parameters are not allowed on login ticket endpoints',
                });
              }
              if (Object.keys(payload).length > 0) {
                throw new SwarmNetworkError({
                  code: 'invalid_argument',
                  message: 'createLoginTicket does not accept request parameters',
                });
              }
              return noStoreJson(await account.createLoginTicket());
            }
            case 'redeemLoginTicket': {
              if (url.search !== '') {
                throw new SwarmNetworkError({
                  code: 'invalid_argument',
                  message: 'Query parameters are not allowed on login ticket endpoints',
                });
              }
              enrolling = true;
              try {
                return noStoreJson(
                  await account.redeemLoginTicket(payload as Parameters<NetworkAccountService['redeemLoginTicket']>[0]),
                );
              } finally { enrolling = false; }
            }
            default:
              return noStoreJson({ error: `Unknown swarm account action: ${action}`, code: 'NOT_FOUND' }, 404);
          }
        }
      }
      return noStoreJson({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    } catch (error) {
      const normalized = normalizeSdkError(error, 'protocol_error');
      return noStoreJson(
        {
          error: redactLoginTicketText(normalized.message),
          code: normalized.code,
          ...(normalized.latestEpoch !== undefined ? { latestEpoch: normalized.latestEpoch } : {}),
        },
        swarmErrorHttpStatus(normalized.code),
      );
    }
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (closed) return;
      closed = true;
      clearExpiryTimer();
      clearReconnectTimer();
      clearPendingClaimTimer();
      pendingEpoch += 1;

      if (initPromise) {
        await initPromise.catch(() => {});
      }

      const prevNet = activeNetwork;
      activeNetwork = null;
      if (prevNet) {
        await prevNet.close().catch(() => {});
      }

      const prevIdentity = currentIdentity;
      currentIdentity = null;
      if (prevIdentity !== null) {
        const event: IdentityChangeEvent = {
          identity: null,
          previous: prevIdentity,
          membershipEpoch: currentEpoch,
          reason: 'closed',
          network: null,
        };
        for (const listener of [...identityListeners]) {
          try {
            listener(event);
          } catch {
            // ignore
          }
        }
      }
      identityListeners.clear();
      observationBus.close();

      if (sdkHandle) {
        const handleToClose = sdkHandle;
        sdkHandle = null;
        await handleToClose.close().catch(() => {});
      }
    })();
    return closePromise;
  }

  return {
    ready: () => ensureInitialized(),
    status,
    account,
    getNetwork,
    requireNetwork,
    onIdentityChange(listener: (event: IdentityChangeEvent) => void): () => void {
      if (closed) return () => {};
      identityListeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        identityListeners.delete(listener);
      };
    },
    observe(listener: (event: NetworkObservationEvent) => void): () => void {
      return observationBus.subscribe(listener);
    },
    getObservations(limit?: number): readonly NetworkObservationEvent[] {
      return observationBus.snapshot(limit);
    },
    updateAccessPolicy(patch: Partial<SwarmAccessPolicy>): void {
      accessPolicy = normalizeAccessPolicy({ ...accessPolicy, ...patch });
      activeNetwork?.applyAccessPolicy(accessPolicy);
    },
    getAccessPolicy(): SwarmAccessPolicy {
      return { ...accessPolicy };
    },
    setRelayTransit,
    getRelayTransit(): boolean {
      return relayTransitAllowed;
    },
    handleHttp,
    close,
  };
}
