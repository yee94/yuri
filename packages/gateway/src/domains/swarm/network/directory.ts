import type { Identity, Offer } from '../contracts.ts';
import type { TandemOffer, TandemOfferKey, TandemWatchEvent } from './sdk-types.ts';

const textDecoder = new TextDecoder();

export interface OfferDirectoryOptions {
  readonly now?: () => number;
}

export interface ServiceWatchMeta {
  readonly lastCursor?: string;
  readonly stale: boolean;
  readonly staleReason?: string;
}

export interface OfferDirectory {
  applyEvent(service: string, event: TandemWatchEvent): void;
  upsertLocalOffer(offer: TandemOffer): void;
  removeLocalOffer(key: TandemOfferKey): void;
  invalidateOffer(service: string, instanceId: string, offerId: string): void;
  markDeviceRevoked(deviceId: string): void;
  list(service: string): readonly Offer[];
  listAllTandemOffers(): readonly TandemOffer[];
  resolveEligibleOffer(offer: Offer): { readonly ok: true; readonly tandemOffer: TandemOffer } | { readonly ok: false; readonly reason: 'stale_offer' | 'revoked' | 'expired' | 'not_found' };
  getWatchMeta(service: string): ServiceWatchMeta;
  clear(): void;
}

interface PendingSnapshot {
  readonly snapshotId: string;
  readonly items: TandemOffer[];
}

interface CompatibleRevisionTrack {
  readonly signature: string;
  readonly revisions: Set<string>;
}

interface ServiceState {
  readonly offers: Map<string, TandemOffer>;
  readonly compatibleRevisions: Map<string, CompatibleRevisionTrack>;
  readonly tombstones: Map<string, number>;
  pendingSnapshot: PendingSnapshot | null;
  lastCursor?: string;
  stale: boolean;
  staleReason?: string;
}

export function offerKeyString(key: TandemOfferKey): string {
  return `${key.issuerId}|${key.accountId}|${key.networkId}|${key.appId}|${key.deviceId}|${key.instanceId}|${key.service}|${key.offerId}`;
}

export function decodeOpaqueMetadata(opaque: Uint8Array | Record<string, unknown> | string): Record<string, unknown> {
  if (typeof opaque === 'string') {
    if (!opaque) return {};
    try {
      const parsed: unknown = JSON.parse(opaque);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (opaque instanceof Uint8Array) {
    if (opaque.byteLength === 0) return {};
    try {
      const parsed: unknown = JSON.parse(textDecoder.decode(opaque));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (opaque && typeof opaque === 'object' && !Array.isArray(opaque)) {
    return { ...opaque };
  }
  return {};
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
    .join(',')}}`;
}

function businessSignature(offer: TandemOffer): string {
  const features = [...(offer.features ?? [])].sort().join(',');
  const metaCanonical = canonicalJson(decodeOpaqueMetadata(offer.opaqueMetadata));
  return `${offer.major}|${features}|${metaCanonical}`;
}

export function toContractOffer(tandemOffer: TandemOffer): Offer {
  return {
    id: tandemOffer.key.offerId,
    service: tandemOffer.key.service,
    instanceId: tandemOffer.key.instanceId,
    deviceId: tandemOffer.key.deviceId,
    revision: tandemOffer.revision,
    expiresAt: tandemOffer.expiresAt,
    metadata: decodeOpaqueMetadata(tandemOffer.opaqueMetadata),
  };
}

export function createOfferDirectory(self: Identity, options: OfferDirectoryOptions = {}): OfferDirectory {
  const now = options.now ?? (() => Date.now());
  const services = new Map<string, ServiceState>();
  const localOffers = new Map<string, TandemOffer>();
  const localCompatibleRevisions = new Map<string, CompatibleRevisionTrack>();
  const revokedDevices = new Set<string>();

  function getOrCreateService(service: string): ServiceState {
    let state = services.get(service);
    if (!state) {
      state = {
        offers: new Map(),
        compatibleRevisions: new Map(),
        tombstones: new Map(),
        pendingSnapshot: null,
        stale: false,
      };
      services.set(service, state);
    }
    return state;
  }

  function belongsToTenantAndApp(key: TandemOfferKey): boolean {
    return (
      key.issuerId === self.issuerId &&
      key.accountId === self.accountId &&
      key.networkId === self.networkId &&
      key.appId === self.appId
    );
  }

  function isOfferActive(offer: TandemOffer): boolean {
    if (!belongsToTenantAndApp(offer.key)) return false;
    if (revokedDevices.has(offer.key.deviceId)) return false;
    if (offer.expiresAt <= now()) return false;
    return true;
  }

  function updateCompatibilityTrack(
    map: Map<string, CompatibleRevisionTrack>,
    key: string,
    offer: TandemOffer,
    previousTrack?: CompatibleRevisionTrack,
  ): void {
    const sig = businessSignature(offer);
    const existing = previousTrack ?? map.get(key);
    if (existing && existing.signature === sig) {
      const nextSet = new Set(existing.revisions);
      nextSet.add(offer.revision);
      map.set(key, { signature: sig, revisions: nextSet });
    } else {
      // Any change to major, features, or business metadata resets compatible revisions so old callers must re-filter
      map.set(key, { signature: sig, revisions: new Set([offer.revision]) });
    }
  }

  function applyUpsert(
    state: ServiceState,
    offer: TandemOffer,
    priorCompat?: Map<string, CompatibleRevisionTrack>,
  ): void {
    if (!belongsToTenantAndApp(offer.key)) return;
    if (revokedDevices.has(offer.key.deviceId)) return;

    const k = offerKeyString(offer.key);
    const tombstoneGen = state.tombstones.get(k);
    if (tombstoneGen !== undefined && offer.generation <= tombstoneGen) {
      return;
    }

    const existing = state.offers.get(k);
    if (existing && offer.generation < existing.generation) {
      return;
    }

    state.offers.set(k, offer);
    updateCompatibilityTrack(state.compatibleRevisions, k, offer, priorCompat?.get(k));
  }

  function isRevisionCompatible(
    candidate: TandemOffer,
    requestedOffer: Offer,
    compat?: CompatibleRevisionTrack,
  ): boolean {
    const candidateMeta = canonicalJson(decodeOpaqueMetadata(candidate.opaqueMetadata));
    const requestedMeta = canonicalJson(requestedOffer.metadata);
    if (candidateMeta !== requestedMeta) {
      return false;
    }
    if (candidate.revision === requestedOffer.revision) {
      return true;
    }
    if (compat && compat.signature === businessSignature(candidate) && compat.revisions.has(requestedOffer.revision)) {
      return true;
    }
    return false;
  }

  return {
    applyEvent(service: string, event: TandemWatchEvent): void {
      const state = getOrCreateService(service);

      if (event.type === 'snapshot') {
        if (!state.pendingSnapshot || state.pendingSnapshot.snapshotId !== event.snapshotId) {
          state.pendingSnapshot = {
            snapshotId: event.snapshotId,
            items: [],
          };
        }
        for (const item of event.items) {
          if (belongsToTenantAndApp(item.key)) {
            state.pendingSnapshot.items.push(item);
          }
        }

        const isFinalPage = event.next === undefined || event.next === null || event.next === '';
        if (!isFinalPage) {
          return;
        }

        const completedItems = state.pendingSnapshot.items;
        const priorCompat = new Map(state.compatibleRevisions);
        state.pendingSnapshot = null;
        state.offers.clear();
        state.compatibleRevisions.clear();
        for (const item of completedItems) {
          applyUpsert(state, item, priorCompat);
        }
        state.lastCursor = String(event.cursor);
        state.stale = false;
        state.staleReason = undefined;
        return;
      }

      if (event.type === 'stale') {
        state.pendingSnapshot = null;
        state.stale = true;
        state.staleReason = event.reason;
        if (event.lastCursor !== undefined && event.lastCursor !== '') {
          state.lastCursor = String(event.lastCursor);
        }
        if (event.reason === 'revoked' || event.reason === 'permission_changed') {
          state.offers.clear();
          state.compatibleRevisions.clear();
        }
        return;
      }

      if (!belongsToTenantAndApp(event.key)) {
        return;
      }

      const k = offerKeyString(event.key);
      state.lastCursor = String(event.cursor);
      state.stale = false;
      state.staleReason = undefined;

      if (event.type === 'removed') {
        const prevTomb = state.tombstones.get(k);
        const nextTomb = prevTomb === undefined ? event.generation : Math.max(prevTomb, event.generation);
        state.tombstones.set(k, nextTomb);
        const existing = state.offers.get(k);
        if (existing && existing.generation <= nextTomb) {
          state.offers.delete(k);
          state.compatibleRevisions.delete(k);
        }
        if (event.reason === 'revoked') {
          revokedDevices.add(event.key.deviceId);
        }
        return;
      }

      if (event.offer) {
        applyUpsert(state, event.offer);
      }
    },

    upsertLocalOffer(offer: TandemOffer): void {
      if (!belongsToTenantAndApp(offer.key)) return;
      const k = offerKeyString(offer.key);
      localOffers.set(k, offer);
      updateCompatibilityTrack(localCompatibleRevisions, k, offer);
    },

    removeLocalOffer(key: TandemOfferKey): void {
      const k = offerKeyString(key);
      localOffers.delete(k);
      localCompatibleRevisions.delete(k);
      const state = services.get(key.service);
      if (state) {
        const existing = state.offers.get(k);
        if (existing) {
          state.tombstones.set(k, Math.max(state.tombstones.get(k) ?? 0, existing.generation));
          state.offers.delete(k);
          state.compatibleRevisions.delete(k);
        }
      }
    },

    invalidateOffer(service: string, instanceId: string, offerId: string): void {
      const state = services.get(service);
      if (!state) return;
      for (const [k, offer] of state.offers) {
        if (offer.key.instanceId === instanceId && offer.key.offerId === offerId) {
          state.offers.delete(k);
          state.compatibleRevisions.delete(k);
        }
      }
    },

    markDeviceRevoked(deviceId: string): void {
      revokedDevices.add(deviceId);
      for (const state of services.values()) {
        for (const [k, offer] of state.offers) {
          if (offer.key.deviceId === deviceId) {
            state.tombstones.set(k, Math.max(state.tombstones.get(k) ?? 0, offer.generation));
            state.offers.delete(k);
            state.compatibleRevisions.delete(k);
          }
        }
      }
      for (const [k, offer] of localOffers) {
        if (offer.key.deviceId === deviceId) {
          localOffers.delete(k);
          localCompatibleRevisions.delete(k);
        }
      }
    },

    list(service: string): readonly Offer[] {
      const merged = new Map<string, TandemOffer>();
      const state = services.get(service);
      if (state) {
        for (const [k, offer] of state.offers) {
          if (isOfferActive(offer)) {
            merged.set(k, offer);
          }
        }
      }
      for (const [k, offer] of localOffers) {
        if (offer.key.service === service && isOfferActive(offer)) {
          const existing = merged.get(k);
          if (
            !existing ||
            offer.generation > existing.generation ||
            (offer.generation === existing.generation && offer.expiresAt > existing.expiresAt)
          ) {
            merged.set(k, offer);
          }
        }
      }

      return [...merged.values()]
        .sort((a, b) => {
          const instCmp = a.key.instanceId.localeCompare(b.key.instanceId);
          if (instCmp !== 0) return instCmp;
          return a.key.offerId.localeCompare(b.key.offerId);
        })
        .map(toContractOffer);
    },

    listAllTandemOffers(): readonly TandemOffer[] {
      const merged = new Map<string, TandemOffer>();
      for (const state of services.values()) {
        for (const [k, offer] of state.offers) {
          if (isOfferActive(offer)) {
            merged.set(k, offer);
          }
        }
      }
      for (const [k, offer] of localOffers) {
        if (isOfferActive(offer)) {
          const existing = merged.get(k);
          if (
            !existing ||
            offer.generation > existing.generation ||
            (offer.generation === existing.generation && offer.expiresAt > existing.expiresAt)
          ) {
            merged.set(k, offer);
          }
        }
      }
      return [...merged.values()];
    },

    resolveEligibleOffer(offer: Offer) {
      if (revokedDevices.has(offer.deviceId)) {
        return { ok: false, reason: 'revoked' } as const;
      }
      if (offer.expiresAt <= now()) {
        return { ok: false, reason: 'expired' } as const;
      }

      const matchKey = (candidate: TandemOffer) =>
        candidate.key.service === offer.service &&
        candidate.key.instanceId === offer.instanceId &&
        candidate.key.deviceId === offer.deviceId &&
        candidate.key.offerId === offer.id;

      // Prefer directory state when it has a newer generation/endpoints (e.g. after updateEndpoints)
      const state = services.get(offer.service);
      let dirMatch: { readonly key: string; readonly item: TandemOffer } | undefined;
      if (state) {
        for (const [k, item] of state.offers) {
          if (matchKey(item)) {
            dirMatch = { key: k, item };
            break;
          }
        }
      }

      let localMatch: { readonly key: string; readonly item: TandemOffer } | undefined;
      for (const [k, local] of localOffers) {
        if (matchKey(local)) {
          localMatch = { key: k, item: local };
          break;
        }
      }

      const chosen =
        dirMatch && localMatch
          ? dirMatch.item.generation >= localMatch.item.generation
            ? { item: dirMatch.item, compat: state!.compatibleRevisions.get(dirMatch.key) }
            : { item: localMatch.item, compat: localCompatibleRevisions.get(localMatch.key) }
          : dirMatch
            ? { item: dirMatch.item, compat: state!.compatibleRevisions.get(dirMatch.key) }
            : localMatch
              ? { item: localMatch.item, compat: localCompatibleRevisions.get(localMatch.key) }
              : undefined;

      if (!chosen) {
        return { ok: false, reason: 'not_found' } as const;
      }
      if (!isOfferActive(chosen.item)) {
        return { ok: false, reason: 'expired' } as const;
      }
      if (!isRevisionCompatible(chosen.item, offer, chosen.compat)) {
        return { ok: false, reason: 'stale_offer' } as const;
      }
      return { ok: true, tandemOffer: chosen.item } as const;
    },

    getWatchMeta(service: string): ServiceWatchMeta {
      const state = services.get(service);
      if (!state) return { stale: false };
      return {
        lastCursor: state.lastCursor,
        stale: state.stale,
        staleReason: state.staleReason,
      };
    },

    clear(): void {
      services.clear();
      localOffers.clear();
      localCompatibleRevisions.clear();
      revokedDevices.clear();
    },
  };
}
