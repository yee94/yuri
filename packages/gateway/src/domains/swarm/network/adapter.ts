import type { Handler, Identity, Network, Offer, Publication, RouteListener, TransferCost } from '../contracts.ts';
import {
  assertValidNamedService,
  evaluateInboundAuthorization,
  type InboundAuthorizer,
  type SwarmAccessPolicy,
} from './access-control.ts';
import { createOfferDirectory, offerKeyString, type OfferDirectory } from './directory.ts';
import { isSwarmNetworkError, normalizeSdkError, SwarmNetworkError } from './errors.ts';
import {
  executeClientHttpOverStream,
  handleServerHttpOverStream,
  sendStreamErrorAndClose,
  type StreamByteMetrics,
} from './framing.ts';
import type { NetworkObservationEvent, ObservationBus } from './observability.ts';
import { TANDEM_CAP_BITS, type RouteIntent } from './sdk-types.ts';
import type {
  TandemLease,
  TandemNetworkHandle,
  TandemObserveEvent,
  TandemOffer,
  TandemRoute,
  TandemRouteEstimate,
  TandemStream,
  TandemSubscription,
  TandemWatchEvent,
} from './sdk-types.ts';

export interface SwarmNetwork extends Network {
  readonly self: Identity;
  /** Captured at verified join, independent of later membership or discovery changes. */
  readonly firstDevice: boolean;
  readonly membershipEpoch: number;
  list(service: string): readonly Offer[];
  publish(service: string, metadata: Record<string, unknown>, handler: Handler): Publication;
  request(
    eligible: readonly Offer[],
    request: Request,
    onRoute?: RouteListener,
  ): Promise<Response>;
  syncService(service: string): Promise<readonly Offer[]>;
  flushPublications(): Promise<void>;
  observe(listener: (event: NetworkObservationEvent) => void): () => void;
  /** Toggle relay transit enforcement (also matches monitor's `setAllowRelayTransit` hook). */
  setAllowRelayTransit(allowed: boolean): Promise<void>;
}

export interface InternalSwarmNetwork extends SwarmNetwork {
  updateMembershipEpoch(epoch: number, expiresAt?: number): void;
  handleDeviceRevoked(deviceId: string): void;
  reconcileAuthorizedDevices(activeDeviceIds: ReadonlySet<string>): void;
  applyAccessPolicy(policy: SwarmAccessPolicy): void;
  enforceRelayTransit(allowed: boolean): Promise<void>;
  refreshWatchedServices(): Promise<void>;
  listServicesByDevice(): Map<string, readonly string[]>;
  close(): Promise<void>;
}

export interface CreateSwarmNetworkOptions {
  readonly routingMode?: 'off' | 'observe' | 'adaptive';
  readonly handle: TandemNetworkHandle;
  readonly self: Identity;
  readonly membershipEpoch: number;
  readonly membershipExpiresAt: number;
  readonly callerGrant: string;
  readonly observationBus: ObservationBus;
  readonly getAccessPolicy: () => SwarmAccessPolicy;
  readonly getRelayTransit: () => boolean;
  readonly onSetRelayTransit?: (allowed: boolean) => Promise<void>;
  readonly authorizeInbound?: InboundAuthorizer;
  readonly preloadServices?: readonly string[];
  readonly onSelfRevoked?: () => void;
  readonly onSelfExpired?: () => void;
  readonly onMembershipVerifyRequested?: () => void;
  readonly now?: () => number;
}

interface PublicationEntry {
  readonly token: number;
  readonly service: string;
  readonly handler: Handler;
  withdrawn: boolean;
  lease: TandemLease | null;
  offer: TandemOffer | null;
  pending: Promise<void>;
}

interface TrackedStream {
  readonly stream: TandemStream;
  readonly service: string;
  readonly peerDeviceId: string;
  pathKind: string;
  readonly abortController?: AbortController;
}

function isRelayPath(pathKind: string | undefined): boolean {
  return pathKind === 'relay';
}

function confidenceLabel(value: TandemObserveEvent['confidence']): string | undefined {
  if (typeof value !== 'number') return value;
  if (!Number.isFinite(value) || value < 0 || value > 1) return undefined;
  if (value === 0) return 'unknown';
  return value >= 0.8 ? 'high' : value >= 0.5 ? 'medium' : 'low';
}

function routeIntent(service: string, req: Request): RouteIntent {
  if (service === 'workspace') {
    const path = new URL(req.url).pathname;
    if (path === '/api/fs/raw' && req.method !== 'HEAD') return { goal: 'bulk', direction: 'receive' };
    if (path === '/preview/channel' || path === '/api/terminal/ws') return { goal: 'realtime', direction: 'duplex' };
  }
  if (service === 'folio') {
    if (req.url.endsWith('/v1/ops')) return { goal: 'bulk', direction: 'send' };
    if (req.url.endsWith('/v1/want') || req.url.endsWith('/v1/wantPart')) return { goal: 'bulk', direction: 'receive' };
  }
  return { goal: service === 'desktop' ? 'realtime' : 'interactive', direction: 'duplex' };
}

function routePathToTransport(pathKind: string | undefined): 'local' | 'direct' | 'relay' {
  if (pathKind === 'local') return 'local';
  if (pathKind === 'relay') return 'relay';
  return 'direct';
}

// Globally prioritize transport tiers (local > direct > relay) across all eligible targets,
// and within each tier group strictly by target (deviceId, instanceId) in priority order so:
// 1. Direct paths on ANY eligible target are always attempted before relay on ANY target (F2).
// 2. Multi-instance selection never races different targets. A fixed interactive target can
//    use the SDK's staggered handshake below without duplicating any business frames.
function groupByTransport(routes: readonly TandemRoute[], preserveRank = false): TandemRoute[][] {
  if (preserveRank) {
    const batches: TandemRoute[][] = [];
    for (const route of routes) {
      const last = batches.at(-1);
      const first = last?.[0];
      if (last && first && routePathToTransport(first.path) === routePathToTransport(route.path) &&
          first.offerKey.deviceId === route.offerKey.deviceId && first.offerKey.instanceId === route.offerKey.instanceId) {
        last.push(route);
      } else batches.push([route]);
    }
    return batches;
  }
  const tiers = { local: new Map<string, TandemRoute[]>(), direct: new Map<string, TandemRoute[]>(), relay: new Map<string, TandemRoute[]>() };
  for (const route of routes) {
    const tier = tiers[routePathToTransport(route.path)];
    const key = `${route.offerKey.deviceId}|${route.offerKey.instanceId}`;
    const group = tier.get(key);
    if (group) group.push(route);
    else tier.set(key, [route]);
  }
  return [...tiers.local.values(), ...tiers.direct.values(), ...tiers.relay.values()];
}

function subscribeToTandem<T>(
  sub: TandemSubscription<T>,
  onEvent: (event: T) => void,
): () => void {
  let stopped = false;

  if (typeof sub.subscribe === 'function') {
    const unsub = sub.subscribe((ev) => {
      if (!stopped) onEvent(ev);
    });
    return () => {
      if (stopped) return;
      stopped = true;
      try {
        unsub();
      } catch {
        // ignore unsubscribe errors
      }
      void Promise.resolve(sub.close?.()).catch(() => {});
    };
  }

  if (typeof sub.on === 'function') {
    const unsub = sub.on((ev) => {
      if (!stopped) onEvent(ev);
    });
    return () => {
      if (stopped) return;
      stopped = true;
      try {
        unsub();
      } catch {
        // ignore
      }
      void Promise.resolve(sub.close?.()).catch(() => {});
    };
  }

  const asyncIter = sub[Symbol.asyncIterator];
  if (typeof asyncIter === 'function') {
    const iterator = asyncIter.call(sub);
    void (async () => {
      try {
        while (!stopped) {
          const next = await iterator.next();
          if (next.done || stopped) break;
          onEvent(next.value);
        }
      } catch {
        // subscription terminated
      }
    })();
    return () => {
      if (stopped) return;
      stopped = true;
      void Promise.resolve(iterator.return?.()).catch(() => {});
      void Promise.resolve(sub.close?.()).catch(() => {});
    };
  }

  return () => {
    stopped = true;
    void Promise.resolve(sub.close?.()).catch(() => {});
  };
}

export function createSwarmNetworkAdapter(options: CreateSwarmNetworkOptions): InternalSwarmNetwork {
  const { handle, self, getAccessPolicy, getRelayTransit, authorizeInbound } = options;
  const now = options.now ?? (() => Date.now());
  const directory: OfferDirectory = createOfferDirectory(self, { now });
  const adaptive = options.routingMode !== 'off' && typeof handle.capabilities === 'bigint' && (handle.capabilities & TANDEM_CAP_BITS.adaptiveRouting) !== 0n;

  let membershipEpoch = options.membershipEpoch;
  let membershipExpiresAt = options.membershipExpiresAt;
  let relayEpoch = 0;
  const relayInvalid = (epoch: number, path: string) =>
    isRelayPath(path) && (epoch !== relayEpoch || !getRelayTransit());
  let closed = false;
  // The account service owns the bus across sign-ins. Fence late callbacks from this adapter.
  const observers = new Set<() => void>();
  const observationBus: Pick<ObservationBus, 'emit'> = {
    emit: event => { if (!closed) options.observationBus.emit(event); },
  };
  let nextPubToken = 1;

  const revokedDevices = new Set<string>();
  const publications = new Map<number, PublicationEntry>();
  const pendingWithdrawals = new Set<Promise<unknown>>();
  const serviceWatchers = new Map<string, { unsub: () => void; synced: Promise<void>; markSynced: () => void }>();
  const lastSyncedCacheRef = new Map<string, readonly TandemOffer[]>();
  let statusRefresh: Promise<void> | undefined;
  let nextStatusRefresh = 0;
  const hasSyncedInitial = new Set<string>();
  const activeStreams = new Map<string, TrackedStream>();
  const totals = { sent: 0, received: 0 };
  const trafficEpoch = crypto.randomUUID();
  const affinityByService = new Map<string, string>();
  // One short recovery window per verified service offer. Never share failure history across accounts.
  const directRetryAt = new Map<string, number>();

  function trackWithdrawal(promise: Promise<unknown>): void {
    pendingWithdrawals.add(promise);
    void promise.finally(() => {
      pendingWithdrawals.delete(promise);
    });
  }

  function applySdkSnapshot(service: string, items: readonly TandemOffer[], sourceTag: string): void {
    directory.applyEvent(service, {
      type: 'snapshot',
      snapshotId: `${sourceTag}:${service}:${now()}`,
      items,
      next: null,
      cursor: directory.getWatchMeta(service).lastCursor ?? `${sourceTag}:${now()}`,
    });
    hasSyncedInitial.add(service);
  }

  /**
   * Reconciles our OfferDirectory with TN SDK's `getCachedOffers(service)` which is updated
   * asynchronously on `directory_changed` WebSocket events. Because `refreshOffers()` only
   * replaces the cached array reference on success (and leaves the old reference untouched on
   * failure), reference inequality accurately reflects new authoritative snapshots including
   * withdrawals (even empty `[]`) without ever synthesizing empty views on disconnect.
   */
  function reconcileFromSdkCache(service: string): void {
    if (typeof handle.getCachedOffers !== 'function') return;
    const cached = handle.getCachedOffers(service);
    if (!Array.isArray(cached)) return;
    if (cached === lastSyncedCacheRef.get(service)) return;
    if (!hasSyncedInitial.has(service) && cached.length === 0) return;
    lastSyncedCacheRef.set(service, cached);
    applySdkSnapshot(service, cached, 'sdk-cache');
  }

  // Wire SDK observe() events into sanitized T6 observation bus AND react cleanly to route changes & revocations
  const unsubSdkObserve = subscribeToTandem<TandemObserveEvent>(handle.observe(), (ev) => {
    if (closed) return;
    const kind =
      ev.kind === 'selected' ||
      ev.kind === 'route_evaluated' ||
      ev.kind === 'ready' ||
      ev.kind === 'route_changed' ||
      ev.kind === 'degraded' ||
      ev.kind === 'closed' ||
      ev.kind === 'revoked' ||
      ev.kind === 'stale'
        ? ev.kind
        : 'degraded';
    const alias = ev.peerAlias ?? ev.nodeAlias;
    observationBus.emit({
      ...(kind === 'route_evaluated' ? { ...ev, confidence: confidenceLabel(ev.confidence) } : undefined),
      streamId: ev.streamId,
      kind,
      timestamp: ev.timestamp ?? ev.atMs,
      service: ev.service,
      peerAlias: alias,
      reason: ev.reason,
      handshakeMs: ev.handshakeMs,
      pathKind: ev.path,
      previousPathKind: ev.previousPath ?? ev.oldPath,
      businessBytesSent: ev.businessBytesSent ?? ev.appBytesTx,
      businessBytesReceived: ev.businessBytesReceived ?? ev.appBytesRx,
      wireBytesSent: ev.wireBytesSent ?? ev.wireBytesTx,
      wireBytesReceived: ev.wireBytesReceived ?? ev.wireBytesRx,
      retransmits: ev.retransmits,
      queueDepth: ev.queueDepth,
    });

    // Enforce relay transit prohibition immediately if an active stream switches onto relay mid-flight
    if (kind === 'route_changed' && ev.path) {
      const tracked = activeStreams.get(ev.streamId);
      if (tracked) {
        tracked.pathKind = ev.path;
        if (!getRelayTransit() && isRelayPath(ev.path)) {
          tracked.abortController?.abort();
          void tracked.stream.cancel('relay_transit_disabled').catch(() => {});
          activeStreams.delete(ev.streamId);
          observationBus.emit({
            streamId: ev.streamId,
            kind: 'closed',
            service: tracked.service,
            peerAlias: tracked.peerDeviceId,
            pathKind: ev.path,
            reason: 'relay_transit_disabled',
          });
        }
      }
    }

    // Revocation handling: NEVER decide identity or delete credentials from truncated/redacted nodeAlias prefixes.
    // Only act directly on an exact full deviceId; otherwise trigger authoritative membership re-verification.
    if (ev.kind === 'revoked' || ev.reason === 'revoked') {
      if (typeof ev.revokedDeviceId === 'string' && ev.revokedDeviceId.length > 0) {
        if (ev.revokedDeviceId === self.deviceId) {
          options.onSelfRevoked?.();
        } else {
          handleDeviceRevoked(ev.revokedDeviceId);
        }
      } else {
        options.onMembershipVerifyRequested?.();
      }
    }
  });

  function isMembershipExpired(): boolean {
    return membershipExpiresAt > 0 && membershipExpiresAt <= now();
  }

  function assertOpenAndValid(): void {
    if (closed) {
      throw new SwarmNetworkError({ code: 'closed', message: 'Swarm network has been closed' });
    }
    if (isMembershipExpired()) {
      options.onSelfExpired?.();
      throw new SwarmNetworkError({ code: 'membership_expired', message: 'Swarm membership has expired' });
    }
  }

  function ensureWatching(service: string): { synced: Promise<void> } {
    const existing = serviceWatchers.get(service);
    if (existing) return existing;

    let markSynced!: () => void;
    let resolved = false;
    const synced = new Promise<void>((resolve) => {
      markSynced = () => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
    });

    const sub = handle.watch(service, 1, directory.getWatchMeta(service).lastCursor);
    const unsub = subscribeToTandem<TandemWatchEvent>(sub, (event) => {
      if (closed) return;
      directory.applyEvent(service, event);
      if (event.type === 'snapshot') {
        const isFinal = event.next === undefined || event.next === null || event.next === '';
        if (isFinal) {
          hasSyncedInitial.add(service);
          if (typeof handle.getCachedOffers === 'function') {
            lastSyncedCacheRef.set(service, handle.getCachedOffers(service));
          }
          markSynced();
        }
      } else if (event.type === 'stale') {
        observationBus.emit({
          streamId: `watch:${service}`,
          kind: event.reason === 'revoked' ? 'revoked' : 'stale',
          service,
          reason: event.reason,
        });
        if (event.reason === 'revoked') {
          options.onMembershipVerifyRequested?.();
        } else if (event.reason === 'expired') {
          options.onSelfExpired?.();
        }
        markSynced();
      } else if (event.type === 'removed' && event.reason === 'revoked') {
        // OfferKey carries exact full deviceId
        handleDeviceRevoked(event.key.deviceId);
        if (event.key.deviceId === self.deviceId) {
          options.onSelfRevoked?.();
        }
      }
    });

    const entry = { unsub, synced, markSynced };
    serviceWatchers.set(service, entry);
    return entry;
  }

  function handleDeviceRevoked(deviceId: string): void {
    revokedDevices.add(deviceId);
    directory.markDeviceRevoked(deviceId);
    for (const [id, tracked] of activeStreams) {
      if (tracked.peerDeviceId === deviceId) {
        tracked.abortController?.abort();
        void tracked.stream.cancel('revoked').catch(() => {});
        activeStreams.delete(id);
        observationBus.emit({
          streamId: id,
          kind: 'revoked',
          service: tracked.service,
          peerAlias: deviceId,
          reason: 'device_revoked',
        });
      }
    }
  }

  function reconcileAuthorizedDevices(activeDeviceIds: ReadonlySet<string>): void {
    const toRevoke = new Set<string>();
    for (const offer of directory.listAllTandemOffers()) {
      if (offer.key.deviceId !== self.deviceId && !activeDeviceIds.has(offer.key.deviceId)) {
        toRevoke.add(offer.key.deviceId);
      }
    }
    for (const tracked of activeStreams.values()) {
      if (tracked.peerDeviceId !== self.deviceId && !activeDeviceIds.has(tracked.peerDeviceId)) {
        toRevoke.add(tracked.peerDeviceId);
      }
    }
    for (const deviceId of toRevoke) {
      handleDeviceRevoked(deviceId);
    }
  }

  function applyAccessPolicy(policy: SwarmAccessPolicy): void {
    for (const [id, tracked] of activeStreams) {
      const blockedByTier = policy.agentAccess === 'off';
      const blockedByDevice = policy.blockedDevices?.includes(tracked.peerDeviceId) ?? false;
      const blockedByService =
        policy.allowedServices !== undefined && !policy.allowedServices.includes(tracked.service);
      if (blockedByTier || blockedByDevice || blockedByService) {
        tracked.abortController?.abort();
        void tracked.stream.cancel('policy_tightened').catch(() => {});
        activeStreams.delete(id);
        observationBus.emit({
          streamId: id,
          kind: 'closed',
          service: tracked.service,
          peerAlias: tracked.peerDeviceId,
          pathKind: tracked.pathKind,
          reason: 'policy_tightened',
        });
      }
    }
  }

  async function enforceRelayTransit(allowed: boolean): Promise<void> {
    const cancels: Promise<unknown>[] = [];
    if (!allowed) {
      relayEpoch++;
      directRetryAt.clear();
      for (const [id, tracked] of activeStreams) {
        if (isRelayPath(tracked.pathKind)) {
          tracked.abortController?.abort();
          cancels.push(tracked.stream.cancel('relay_transit_disabled').catch(() => {}));
          activeStreams.delete(id);
          observationBus.emit({
            streamId: id,
            kind: 'closed',
            service: tracked.service,
            peerAlias: tracked.peerDeviceId,
            pathKind: tracked.pathKind,
            reason: 'relay_transit_disabled',
          });
        }
      }
    }

    if (typeof handle.setAllowRelay === 'function') {
      await handle.setAllowRelay(allowed);
    } else if (typeof handle.updatePolicy === 'function') {
      await handle.updatePolicy({ allowRelay: allowed });
    }

    if (cancels.length > 0) {
      await Promise.allSettled(cancels);
    }
  }

  function publish(service: string, metadata: Record<string, unknown>, handler: Handler): Publication {
    assertOpenAndValid();
    assertValidNamedService(service);
    ensureWatching(service);

    const token = nextPubToken++;
    const entry: PublicationEntry = {
      token,
      service,
      handler,
      withdrawn: false,
      lease: null,
      offer: null,
      pending: Promise.resolve(),
    };

    const inboundHandler = async (
      stream: TandemStream,
      caller: { readonly principal: Identity; readonly purpose: string; readonly openId: string },
    ) => {
      if (closed || entry.withdrawn) {
        await sendStreamErrorAndClose(stream, 'stale_offer', 'Service publication is no longer active');
        return;
      }

      if (!getRelayTransit() && isRelayPath(stream.route.path)) {
        observationBus.emit({
          streamId: stream.streamId,
          kind: 'closed',
          service,
          peerAlias: caller.principal.deviceId,
          pathKind: stream.route.path,
          reason: 'relay_transit_disabled',
        });
        await sendStreamErrorAndClose(stream, 'denied', 'Relay transit is disabled by local policy');
        return;
      }

      const admissionEpoch = relayEpoch;
      const authResult = await evaluateInboundAuthorization(
        {
          service,
          purpose: caller.purpose,
          principal: caller.principal,
          self,
          isLocal: caller.principal.instanceId === self.instanceId,
          membershipEpoch,
          policy: getAccessPolicy(),
        },
        {
          revokedDevices,
          membershipExpired: isMembershipExpired(),
          customAuthorizer: authorizeInbound,
        },
      );

      if (closed || entry.withdrawn || revokedDevices.has(caller.principal.deviceId) ||
          isMembershipExpired() || relayInvalid(admissionEpoch, stream.route.path)) {
        await stream.cancel('admission_invalidated').catch(() => {});
        return;
      }
      if (!authResult.allowed) {
        const code = authResult.code ?? 'denied';
        observationBus.emit({
          streamId: stream.streamId,
          kind: code === 'revoked' ? 'revoked' : 'closed',
          service,
          peerAlias: caller.principal.deviceId,
          pathKind: stream.route.path,
          reason: authResult.reason,
        });
        await sendStreamErrorAndClose(stream, code, authResult.reason);
        return;
      }

      const abortController = new AbortController();
      activeStreams.set(stream.streamId, {
        stream,
        service,
        peerDeviceId: caller.principal.deviceId,
        pathKind: stream.route.path,
        abortController,
      });

      const metrics: StreamByteMetrics = {
        totals,
        businessBytesSent: 0,
        businessBytesReceived: 0,
        wireBytesSent: 0,
        wireBytesReceived: 0,
      };

      const transferStart = performance.now();
      await handleServerHttpOverStream(stream, caller.principal, handler, {
        signal: abortController.signal,
        metrics,
        onComplete: (finalMetrics, err) => {
          activeStreams.delete(stream.streamId);
          observationBus.emit({
            streamId: stream.streamId,
            kind: 'closed',
            service,
            peerAlias: caller.principal.deviceId,
            pathKind: stream.route.path,
            reason: err?.code ?? 'ok',
            transferMs: performance.now() - transferStart,
            businessBytesSent: finalMetrics.businessBytesSent,
            businessBytesReceived: finalMetrics.businessBytesReceived,
            wireBytesSent: finalMetrics.wireBytesSent,
            wireBytesReceived: finalMetrics.wireBytesReceived,
          });
        },
      });
    };

    const ttlMs = 60_000;
    const opaqueCopy = { ...metadata };
    entry.pending = handle
      .publish(service, 1, opaqueCopy, inboundHandler, { ttlMs, autoRenew: true })
      .then(async (lease) => {
        if (entry.withdrawn || closed) {
          await lease.withdraw().catch(() => {});
          return;
        }
        entry.lease = lease;
        const resolvedOfferId = lease.offerKey?.offerId ?? lease.offerId ?? `local_${token}`;
        const resolvedGen = lease.generation ?? token;
        const resolvedRev = lease.revision ?? `rev_${resolvedGen}`;
        const localOffer: TandemOffer = {
          key: {
            issuerId: self.issuerId,
            accountId: self.accountId,
            networkId: self.networkId,
            appId: self.appId,
            deviceId: self.deviceId,
            instanceId: self.instanceId,
            service,
            offerId: resolvedOfferId,
          },
          major: 1,
          features: [],
          membershipEpoch,
          generation: resolvedGen,
          revision: resolvedRev,
          expiresAt: now() + ttlMs,
          opaqueMetadata: opaqueCopy,
        };
        entry.offer = localOffer;
        directory.upsertLocalOffer(localOffer);
      })
      .catch((err) => {
        observationBus.emit({
          streamId: `lease:${service}:${token}`,
          kind: 'degraded',
          service,
          reason: err instanceof Error ? err.message : 'publish_failed',
        });
      });

    publications.set(token, entry);

    const withdraw = () => {
      if (entry.withdrawn) return;
      entry.withdrawn = true;
      if (entry.offer) {
        directory.removeLocalOffer(entry.offer.key);
      }
      publications.delete(token);
      if (entry.lease) {
        const lease = entry.lease;
        entry.lease = null;
        const withdrawal = entry.pending.then(() => lease.withdraw()).catch(() => {});
        entry.pending = withdrawal;
        trackWithdrawal(withdrawal);
      } else {
        trackWithdrawal(entry.pending.catch(() => {}));
      }
    };
    return Object.assign(withdraw, { update(next: Record<string, unknown>) {
      const run = entry.pending.then(async () => {
        if (closed || entry.withdrawn) return;
        const { lease, offer } = entry;
        if (!lease || !offer) throw new Error('Service publication unavailable');
        await lease.update(next);
        if (closed || entry.withdrawn) return;
        entry.offer = { ...offer, opaqueMetadata: next, generation: lease.generation ?? offer.generation,
          revision: lease.revision ?? offer.revision, expiresAt: now() + ttlMs };
        directory.upsertLocalOffer(entry.offer);
      });
      entry.pending = run.catch(() => {});
      return run;
    } });
  }

  const refreshFlights = new Map<string, Promise<void>>();
  function refreshServiceFromSdk(service: string): Promise<void> {
    const pending = refreshFlights.get(service);
    if (pending) return pending;
    const flight = refreshDirectory(service).finally(() => { refreshFlights.delete(service); });
    refreshFlights.set(service, flight);
    return flight;
  }

  async function refreshDirectory(service: string): Promise<void> {
    if (closed) return;
    if (typeof handle.refreshOffers === 'function') {
      const items = await handle.refreshOffers(service, 1);
      if (closed) return;
      if (typeof handle.getCachedOffers === 'function') {
        lastSyncedCacheRef.set(service, handle.getCachedOffers(service));
      }
      applySdkSnapshot(service, items, 'refresh');
      return;
    }
    if (typeof handle.listOffers === 'function') {
      const items = await handle.listOffers(service, 1);
      if (closed) return;
      if (typeof handle.getCachedOffers === 'function') {
        lastSyncedCacheRef.set(service, handle.getCachedOffers(service));
      }
      applySdkSnapshot(service, items, 'list');
    }
  }

  function estimate(offers: readonly Offer[], intent: RouteIntent): readonly TransferCost[] {
    if (!adaptive || !handle.estimate || closed || isMembershipExpired() || !offers.length) return [];
    const eligible = new Map<string, TandemOffer>();
    reconcileFromSdkCache(offers[0]!.service);
    for (const offer of offers) {
      if (offer.service !== offers[0]!.service) continue;
      const resolved = directory.resolveEligibleOffer(offer);
      if (resolved.ok) eligible.set(offerKeyString(resolved.tandemOffer.key), resolved.tandemOffer);
    }
    if (!eligible.size) return [];
    const costs: TransferCost[] = [];
    const allowRelay = getRelayTransit();
    let estimates: readonly TandemRouteEstimate[];
    try {
      estimates = handle.estimate([...eligible.values()], allowRelay ? intent : { ...intent, maxRelays: 0 });
    } catch (error) {
      // Missing measurements do not remove a verified source. Admission errors still propagate.
      const failure = normalizeSdkError(error);
      if (failure.code === 'unavailable' || failure.code === 'stale_offer') return [];
      throw failure;
    }
    for (const sample of estimates) {
      if (!allowRelay && (sample.relayCount > 0 || isRelayPath(sample.path))) continue;
      const key = offerKeyString(sample.offerKey);
      if (!eligible.delete(key)) continue;
      const cost: { -readonly [K in keyof TransferCost]: TransferCost[K] } = {
        instanceId: sample.offerKey.instanceId,
      };
      if (sample.sharedBudgetRef && /^[\w-]{1,64}$/.test(sample.sharedBudgetRef)) {
        cost.sharedBudgetRef = sample.sharedBudgetRef;
      }
      for (const metric of ['setupMs', 'rttMs', 'goodputBps', 'queueMs'] as const) {
        const value = sample[metric];
        if (value !== undefined && Number.isFinite(value) && value >= 0 && (metric !== 'goodputBps' || value > 0)) cost[metric] = value;
      }
      costs.push(cost);
    }
    return costs;
  }

  async function request(
    eligible: readonly Offer[],
    req: Request,
    onRoute?: RouteListener,
  ): Promise<Response> {
    assertOpenAndValid();

    if (eligible.length === 0) {
      throw new SwarmNetworkError({
        code: 'unavailable',
        message: 'No eligible service offers supplied',
      });
    }

    const serviceName = eligible[0]!.service;
    const requestEpoch = relayEpoch;
    reconcileFromSdkCache(serviceName);

    const resolvedOffers: TandemOffer[] = [];
    let sawRevoked = false;
    let sawStale = false;

    for (const offer of eligible) {
      const resolved = directory.resolveEligibleOffer(offer);
      if (resolved.ok) {
        resolvedOffers.push(resolved.tandemOffer);
      } else if (resolved.reason === 'revoked') {
        sawRevoked = true;
      } else if (resolved.reason === 'stale_offer') {
        sawStale = true;
      }
    }

    if (resolvedOffers.length === 0) {
      if (sawRevoked) {
        throw new SwarmNetworkError({ code: 'revoked', message: 'Eligible target device has been revoked' });
      }
      if (sawStale) {
        throw new SwarmNetworkError({ code: 'stale_offer', message: 'Eligible offers are stale; re-filter required' });
      }
      throw new SwarmNetworkError({ code: 'unavailable', message: 'No valid active offers in eligible set' });
    }

    // Keep cross-instance ordering stable. Quality ranking applies within one verified target.
    const useIntent = adaptive && resolvedOffers.length === 1;
    let routes: readonly TandemRoute[];
    try {
      routes = handle.select(resolvedOffers, {
        preferLocal: true,
        preferDirect: true,
        affinity: affinityByService.get(serviceName),
        ...(useIntent ? { intent: routeIntent(serviceName, req) } : undefined),
      });
    } catch (error) {
      throw normalizeSdkError(error, 'unavailable');
    }

    // Real outbound enforcement of relay transit switch: never dial relay routes when disabled
    if (!getRelayTransit()) {
      const directOnly = routes.filter((r) => !isRelayPath(r.path));
      if (directOnly.length === 0) {
        observationBus.emit({
          streamId: `dial:relay-blocked:${serviceName}`,
          kind: 'closed',
          service: serviceName,
          pathKind: 'relay',
          reason: 'relay_transit_disabled',
        });
        throw new SwarmNetworkError({
          code: 'unavailable',
          message: 'Relay transit is disabled by local policy and no direct routes are available',
        });
      }
      routes = directOnly;
    }

    if (routes.length === 0) {
      throw new SwarmNetworkError({ code: 'unavailable', message: 'No selectable routes for eligible offers' });
    }

    const routeGroups = groupByTransport(routes, useIntent && options.routingMode === 'adaptive');
    const fixed = useIntent ? resolvedOffers[0] : undefined;
    const recoveryKey = fixed && routes.some(r => isRelayPath(r.path)) && routes.every(r =>
      r.path !== 'local' && r.offerKey.deviceId === fixed.key.deviceId && r.offerKey.instanceId === fixed.key.instanceId)
      ? `${offerKeyString(fixed.key)}:${fixed.generation}` : undefined;
    if (recoveryKey && (directRetryAt.get(recoveryKey) ?? 0) > now()) {
      // Retain every direct candidate as a fallback if the relay has also become unavailable.
      routeGroups.sort((a, b) => Number(isRelayPath(b[0]?.path)) - Number(isRelayPath(a[0]?.path)));
    } else if (recoveryKey && handle.openRoutes && (serviceName === 'session' || serviceName === 'workspace') &&
        routeGroups.length === 2 && routePathToTransport(routeGroups[0]?.[0]?.path) === 'direct' && isRelayPath(routeGroups[1]?.[0]?.path)) {
      const [direct, relay] = routeGroups;
      // Let one relay handshake start if the first direct dial stalls. The SDK cancels losers.
      routeGroups.splice(0, 2, [direct![0]!, relay![0]!, ...direct!.slice(1), ...relay!.slice(1)]);
    }
    let directFailed = false;

    let lastPreDispatchError: SwarmNetworkError | null = null;

    for (const instanceRoutes of routeGroups) {
      if (req.signal?.aborted) {
        throw new SwarmNetworkError({ code: 'cancelled', message: 'Request cancelled before opening stream' });
      }

      // Re-filter right before open in case setRelayTransit(false) flipped concurrently
      const permittedRoutes = requestEpoch === relayEpoch && getRelayTransit()
        ? instanceRoutes
        : instanceRoutes.filter((r) => !isRelayPath(r.path));
      if (permittedRoutes.length === 0) {
        lastPreDispatchError = new SwarmNetworkError({
          code: 'unavailable',
          message: 'Relay transit is disabled by local policy',
        });
        continue;
      }

      const primaryRoute = permittedRoutes[0]!;
      const expectedDeviceId = primaryRoute.offerKey.deviceId;
      const expectedInstanceId = primaryRoute.offerKey.instanceId;
      const routeKeyId = primaryRoute.offerKey.offerId;
      const purpose = `yuri.${primaryRoute.offerKey.service}`;

      observationBus.emit({
        streamId: `dial:${expectedInstanceId}:${routeKeyId}`,
        kind: 'selected',
        service: primaryRoute.offerKey.service,
        peerAlias: expectedDeviceId,
        pathKind: primaryRoute.path,
      });

      const startedAt = now();
      let stream: TandemStream;
      try {
        if (relayInvalid(requestEpoch, primaryRoute.path)) {
          throw new SwarmNetworkError({ code: 'unavailable', message: 'Relay admission changed before opening' });
        }
        if (typeof handle.openRoutes === 'function' && permittedRoutes.length > 1) {
          stream = await handle.openRoutes(permittedRoutes, purpose, options.callerGrant, req.signal);
        } else {
          stream = await handle.open(primaryRoute, purpose, options.callerGrant, req.signal);
        }
      } catch (error) {
        const mapped = normalizeSdkError(error, 'transportFailedBeforeDispatch');
        observationBus.emit({
          streamId: `dial:${expectedInstanceId}:${routeKeyId}`,
          kind: mapped.code === 'revoked' ? 'revoked' : 'closed',
          service: primaryRoute.offerKey.service,
          peerAlias: expectedDeviceId,
          pathKind: primaryRoute.path,
          reason: mapped.code,
        });

        if (mapped.code === 'transportFailedBeforeDispatch') {
          if (recoveryKey && !isRelayPath(primaryRoute.path)) directFailed = true;
          if (
            routePathToTransport(primaryRoute.path) !== 'relay' &&
            affinityByService.get(serviceName) === expectedInstanceId
          ) {
            affinityByService.delete(serviceName);
          }
          lastPreDispatchError = mapped;
          if (instanceRoutes === routeGroups.at(-1)) void refreshServiceFromSdk(primaryRoute.offerKey.service).catch(() => {});
          continue;
        }
        if (mapped.code === 'stale_offer') {
          directory.invalidateOffer(primaryRoute.offerKey.service, expectedInstanceId, routeKeyId);
          void refreshServiceFromSdk(primaryRoute.offerKey.service).catch(() => {});
        }
        if (mapped.code === 'revoked') {
          handleDeviceRevoked(expectedDeviceId);
        }
        throw mapped;
      }

      // An SDK can settle open after the caller has cancelled or switched accounts.
      if (req.signal.aborted || closed || isMembershipExpired() || revokedDevices.has(expectedDeviceId)) {
        const code = req.signal.aborted ? 'cancelled' : closed ? 'closed' : isMembershipExpired() ? 'membership_expired' : 'revoked';
        await stream.cancel(code).catch(() => {});
        observationBus.emit({ streamId: stream.streamId, kind: 'closed', service: serviceName, reason: code });
        throw new SwarmNetworkError({ code, message: 'Request invalidated during open', streamId: stream.streamId });
      }
      // Defense in depth: verify opened stream did not land on relay when relay transit is disabled
      if (relayInvalid(requestEpoch, stream.route.path)) {
        await stream.cancel('relay_transit_disabled').catch(() => {});
        observationBus.emit({
          streamId: stream.streamId,
          kind: 'closed',
          service: primaryRoute.offerKey.service,
          peerAlias: stream.peer.deviceId,
          pathKind: stream.route.path,
          reason: 'relay_transit_disabled',
        });
        lastPreDispatchError = new SwarmNetworkError({
          code: 'unavailable',
          message: 'Relay transit is disabled by local policy',
          streamId: stream.streamId,
        });
        continue;
      }

      // Defense in depth: verify peer principal matches expected tenant, app, and target instance
      if (
        stream.peer.issuerId !== self.issuerId ||
        stream.peer.accountId !== self.accountId ||
        stream.peer.networkId !== self.networkId ||
        stream.peer.appId !== self.appId ||
        stream.peer.deviceId !== expectedDeviceId ||
        stream.peer.instanceId !== expectedInstanceId
      ) {
        await stream.cancel('cross_tenant_peer').catch(() => {});
        throw new SwarmNetworkError({
          code: 'denied',
          message: 'Peer principal does not match verified target instance and application tenant',
          streamId: stream.streamId,
        });
      }

      const route = stream.route ?? primaryRoute;
      const establishedTransport = routePathToTransport(route.path);

      const handshakeMs = Math.max(0, now() - startedAt);
      observationBus.emit({
        streamId: stream.streamId,
        kind: 'ready',
        service: route.offerKey.service,
        peerAlias: stream.peer.deviceId,
        pathKind: route.path,
        handshakeMs,
      });

      // Authoritative F1 path callback: strictly invoked after stream establishment and BEFORE any business byte is sent,
      // derived solely from the locally verified transport route and never forgeable by remote response metadata.
      if (onRoute) {
        try {
          onRoute(establishedTransport, stream.streamId);
        } catch {
          // Isolate observer callback errors from request execution
        }
      }

      // A route callback may synchronously change policy before the first service frame.
      if (closed || isMembershipExpired() || revokedDevices.has(stream.peer.deviceId) ||
          relayInvalid(requestEpoch, stream.route.path)) {
        await stream.cancel('admission_invalidated').catch(() => {});
        throw new SwarmNetworkError({ code: 'unavailable', message: 'Admission changed before dispatch' });
      }
      const outboundAbort = new AbortController();
      activeStreams.set(stream.streamId, {
        stream,
        service: route.offerKey.service,
        peerDeviceId: stream.peer.deviceId,
        pathKind: route.path,
        abortController: outboundAbort,
      });

      const metrics: StreamByteMetrics = {
        totals,
        businessBytesSent: 0,
        businessBytesReceived: 0,
        wireBytesSent: 0,
        wireBytesReceived: 0,
      };

      try {
        const transferStart = performance.now();
        const response = await executeClientHttpOverStream(stream, req, {
          metrics,
          onComplete: (finalMetrics, err) => {
            activeStreams.delete(stream.streamId);
            observationBus.emit({
              streamId: stream.streamId,
              kind: err?.code === 'revoked' ? 'revoked' : 'closed',
              service: route.offerKey.service,
              peerAlias: stream.peer.deviceId,
              pathKind: route.path,
              reason: err?.code ?? 'ok',
              transferMs: performance.now() - transferStart,
              businessBytesSent: finalMetrics.businessBytesSent,
              businessBytesReceived: finalMetrics.businessBytesReceived,
              wireBytesSent: finalMetrics.wireBytesSent,
              wireBytesReceived: finalMetrics.wireBytesReceived,
            });
          },
        });
        // Only record affinity for local/direct paths so a relay-only fallback never outranks directly reachable peers
        if (establishedTransport !== 'relay') {
          if (recoveryKey) directRetryAt.delete(recoveryKey);
          affinityByService.set(serviceName, route.offerKey.instanceId);
        } else if (recoveryKey && (directFailed || !isRelayPath(primaryRoute.path)) && requestEpoch === relayEpoch && !req.signal.aborted) {
          if (directRetryAt.size >= 256) directRetryAt.delete(directRetryAt.keys().next().value!);
          directRetryAt.set(recoveryKey, now() + 30_000);
        }
        return response;
      } catch (error) {
        activeStreams.delete(stream.streamId);
        const mapped = isSwarmNetworkError(error) ? error : normalizeSdkError(error, 'delivery_unknown');
        if (mapped.code === 'transportFailedBeforeDispatch') {
          lastPreDispatchError = mapped;
          void refreshServiceFromSdk(route.offerKey.service).catch(() => {});
          continue;
        }
        if (mapped.code === 'stale_offer') {
          directory.invalidateOffer(route.offerKey.service, route.offerKey.instanceId, route.offerKey.offerId);
          void refreshServiceFromSdk(route.offerKey.service).catch(() => {});
        }
        if (mapped.code === 'revoked') {
          handleDeviceRevoked(stream.peer.deviceId);
        }
        throw mapped;
      }
    }

    throw (
      lastPreDispatchError ??
      new SwarmNetworkError({
        code: 'unavailable',
        message: 'All eligible service routes failed before dispatch',
      })
    );
  }

  for (const svc of options.preloadServices ?? []) {
    ensureWatching(svc);
  }

  return {
    self,
    firstDevice: options.membershipEpoch === 1,
    trafficSample: () => ({ epoch: trafficEpoch, at: performance.now(), ...totals, active: activeStreams.size }),
    get membershipEpoch() {
      return membershipEpoch;
    },
    list(service: string): readonly Offer[] {
      if (closed || isMembershipExpired()) return [];
      ensureWatching(service);
      reconcileFromSdkCache(service);
      return directory.list(service);
    },
    publish,
    request,
    ...(adaptive && handle.estimate ? { estimate } : undefined),
    async syncService(service: string): Promise<readonly Offer[]> {
      assertOpenAndValid();
      if (typeof handle.refreshOffers === 'function' || typeof handle.listOffers === 'function') {
        await refreshServiceFromSdk(service);
        ensureWatching(service);
        return directory.list(service);
      }
      const existing = serviceWatchers.get(service);
      if (existing) {
        existing.unsub();
        serviceWatchers.delete(service);
      }
      const watcher = ensureWatching(service);
      await watcher.synced;
      return directory.list(service);
    },
    async flushPublications(): Promise<void> {
      await Promise.allSettled([
        ...[...publications.values()].map((p) => p.pending.catch(() => {})),
        ...pendingWithdrawals,
      ]);
    },
    async setAllowRelayTransit(allowed: boolean): Promise<void> {
      assertOpenAndValid();
      if (options.onSetRelayTransit) {
        await options.onSetRelayTransit(allowed);
      } else {
        await enforceRelayTransit(allowed);
      }
    },
    async refreshWatchedServices(): Promise<void> {
      if (closed) return;
      if (statusRefresh) return statusRefresh;
      // SDK watches already update the cache on directory changes. Keep a bounded
      // repair pass for missed events. Explicit syncService calls remain immediate.
      if (handle.getCachedOffers && now() < nextStatusRefresh) return;
      const names = new Set<string>(serviceWatchers.keys());
      for (const pub of publications.values()) {
        if (!pub.withdrawn) names.add(pub.service);
      }
      if (names.size === 0) return;

      if (typeof handle.refreshOffers === 'function') {
        statusRefresh = Promise.allSettled([...names].map((svc) => refreshServiceFromSdk(svc)))
          .then(results => { nextStatusRefresh = now() + (results.some(r => r.status === 'rejected') ? 1000 : 10000); })
          .finally(() => { statusRefresh = undefined; });
        return statusRefresh;
      }
      for (const svc of names) {
        reconcileFromSdkCache(svc);
      }
    },
    listServicesByDevice(): Map<string, readonly string[]> {
      for (const svc of serviceWatchers.keys()) {
        reconcileFromSdkCache(svc);
      }
      const byDevice = new Map<string, Set<string>>();
      for (const offer of directory.listAllTandemOffers()) {
        let set = byDevice.get(offer.key.deviceId);
        if (!set) {
          set = new Set<string>();
          byDevice.set(offer.key.deviceId, set);
        }
        set.add(offer.key.service);
      }
      const result = new Map<string, readonly string[]>();
      for (const [deviceId, set] of byDevice) {
        result.set(deviceId, [...set].sort());
      }
      return result;
    },
    observe(listener: (event: NetworkObservationEvent) => void): () => void {
      assertOpenAndValid();
      const unsubscribe = options.observationBus.subscribe(event => { if (!closed) listener(event); });
      observers.add(unsubscribe);
      return () => { observers.delete(unsubscribe); unsubscribe(); };
    },
    updateMembershipEpoch(nextEpoch: number, nextExpiresAt?: number): void {
      membershipEpoch = nextEpoch;
      if (nextExpiresAt !== undefined) {
        membershipExpiresAt = nextExpiresAt;
      }
    },
    handleDeviceRevoked,
    reconcileAuthorizedDevices,
    applyAccessPolicy,
    enforceRelayTransit,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;

      unsubSdkObserve();
      for (const unsubscribe of observers) unsubscribe();
      observers.clear();
      for (const watcher of serviceWatchers.values()) {
        watcher.markSynced();
        watcher.unsub();
      }
      serviceWatchers.clear();

      const withdrawals: Promise<unknown>[] = [...pendingWithdrawals];
      for (const entry of publications.values()) {
        entry.withdrawn = true;
        if (entry.lease) {
          const lease = entry.lease;
          withdrawals.push(entry.pending.then(() => lease.withdraw()).catch(() => {}));
        } else {
          withdrawals.push(entry.pending.catch(() => {}));
        }
      }
      publications.clear();

      const streamCancels: Promise<unknown>[] = [];
      for (const tracked of activeStreams.values()) {
        tracked.abortController?.abort();
        streamCancels.push(tracked.stream.cancel('network_closed').catch(() => {}));
      }
      activeStreams.clear();

      directory.clear();
      await Promise.allSettled([...withdrawals, ...streamCancels]);
    },
  };
}
