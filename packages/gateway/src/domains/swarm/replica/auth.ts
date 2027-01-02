import type { Identity, Offer } from '../contracts.ts';
import type { ReplicaStore } from './store.ts';
import {
  FOLIO_STATUS,
  FolioError,
  type AuthPolicyPatch,
  type AuthVerifyResult,
  type FolioNativeAuth,
  type FolioOp,
  type HelloIdentityPayload,
  type LocalIdentityRecord,
  type NativeAuthPolicy,
  type PeerAccessRule,
  type PeerKeyAttestation,
  type PeerKeyRecord,
  type ReplicaAuthConfig,
  type ReplicaOperation,
  type RevokePeerTarget,
  type SignedEnvelope,
  type SignedGrant,
} from './types.ts';

const IDENTITY_PROOF_SCOPE = '__folio_identity__';
const ATTESTATION_SCOPE = '__folio_peer_attestation__';
const SELF_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

function sameSpace(self: Identity, peer: Identity): boolean {
  return (
    self.issuerId === peer.issuerId &&
    self.accountId === peer.accountId &&
    self.networkId === peer.networkId &&
    self.appId === peer.appId
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function scopeMatchesRule(ruleScopes: readonly string[], scope: string): boolean {
  return ruleScopes.includes('*') || ruleScopes.includes(scope);
}

export function isSignedEnvelopeShape(v: unknown): v is SignedEnvelope {
  if (!isRecord(v)) return false;
  if (
    typeof v.scope !== 'string' ||
    typeof v.formatEpoch !== 'number' ||
    typeof v.policyEpoch !== 'number' ||
    typeof v.actor !== 'string' ||
    typeof v.signer !== 'string' ||
    typeof v.proof !== 'string' ||
    v.proof.length === 0 ||
    !isRecord(v.grant) ||
    !isRecord(v.op)
  ) {
    return false;
  }
  const g = v.grant;
  return (
    typeof g.grantId === 'string' &&
    typeof g.issuer === 'string' &&
    typeof g.tenant === 'string' &&
    typeof g.app === 'string' &&
    typeof g.space === 'string' &&
    Array.isArray(g.scopes) &&
    typeof g.actor === 'string' &&
    typeof g.publicKey === 'string' &&
    typeof g.deviceId === 'string' &&
    Array.isArray(g.operations) &&
    typeof g.policyEpoch === 'number' &&
    typeof g.expiresAt === 'number' &&
    typeof g.signer === 'string' &&
    typeof g.proof === 'string' &&
    g.proof.length > 0
  );
}

export interface PolicyInvalidationEvent {
  readonly deviceIds?: readonly string[];
  readonly instanceIds?: readonly string[];
  readonly actorIds?: readonly string[];
  readonly all?: boolean;
}

export type TopLevelAuthorizePeer = (
  principal: Identity,
  scope: string,
  operation?: ReplicaOperation,
  direction?: 'inbound' | 'outbound',
) => boolean;

export class ReplicaAuthController {
  readonly mode: 'external-issuer' | 'tandem-peer-pinning';

  private readonly self: Identity;
  private readonly nativeAuth: FolioNativeAuth;
  private readonly store: ReplicaStore;
  private readonly now: () => number;
  private readonly localPrivateKey: string;
  private readonly localPublicKey: string;
  private readonly localActorId: string;
  private readonly resolveOfferPrincipalFn?: (offer: Offer) => Identity | null;

  private currentPolicyEpoch: number;
  private trustedIssuers: string[];
  private localGrant: SignedGrant | null;
  private localGrantsByScope: Map<string, SignedGrant>;
  private peerGrants: PeerAccessRule[];
  private hasExplicitPeerGrants: boolean;
  private authorizePeerFn?: TopLevelAuthorizePeer;
  private readonly revokedDeviceIds: Set<string>;
  private readonly revokedInstanceIds: Set<string>;
  private readonly revokedActors: Set<string>;
  private readonly revokedGrantIds: Set<string>;

  private readonly pinnedByDevice = new Map<string, PeerKeyRecord>();
  private readonly pinnedByActor = new Map<string, string>();
  private readonly pinnedByPubKey = new Map<string, string>();
  private readonly invalidationListeners = new Set<(event: PolicyInvalidationEvent) => void>();
  private policyVersionCounter = 1;
  private pinnedKeysVersionCounter = 0;

  constructor(params: {
    readonly self: Identity;
    readonly nativeAuth: FolioNativeAuth;
    readonly store: ReplicaStore;
    readonly config?: ReplicaAuthConfig;
    readonly topLevelAuthorizePeer?: TopLevelAuthorizePeer;
    readonly topLevelPeerGrants?: readonly PeerAccessRule[];
    readonly explicitActorId?: string;
    readonly now: () => number;
  }) {
    const { self, nativeAuth, store, config, topLevelAuthorizePeer, topLevelPeerGrants, explicitActorId, now } =
      params;

    this.self = self;
    this.nativeAuth = nativeAuth;
    this.store = store;
    this.now = now;
    this.resolveOfferPrincipalFn = config?.resolveOfferPrincipal;

    this.revokedDeviceIds = new Set(config?.revokedDeviceIds ?? []);
    this.revokedInstanceIds = new Set(config?.revokedInstanceIds ?? []);
    this.revokedActors = new Set(config?.revokedActors ?? []);
    this.revokedGrantIds = new Set(config?.revokedGrantIds ?? []);

    const combinedGrants = [...(config?.peerGrants ?? []), ...(topLevelPeerGrants ?? [])];
    this.peerGrants = combinedGrants;
    this.hasExplicitPeerGrants =
      config?.peerGrants !== undefined || topLevelPeerGrants !== undefined;

    if (config?.authorizePeer && topLevelAuthorizePeer) {
      const a = config.authorizePeer;
      const b = topLevelAuthorizePeer;
      this.authorizePeerFn = (principal, scope, op, dir) =>
        Boolean(a(principal, scope, op ?? 'read', dir ?? 'inbound')) && Boolean(b(principal, scope, op, dir));
    } else if (config?.authorizePeer) {
      const a = config.authorizePeer;
      this.authorizePeerFn = (principal, scope, op, dir) =>
        Boolean(a(principal, scope, op ?? 'read', dir ?? 'inbound'));
    } else {
      this.authorizePeerFn = topLevelAuthorizePeer;
    }

    if (config) {
      // Explicit external-issuer mode: validate every required cryptographic credential strictly
      if (!Number.isInteger(config.policyEpoch) || config.policyEpoch < 1) {
        throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG, 'auth.policyEpoch must be a positive integer');
      }
      if (!Array.isArray(config.trustedIssuers) || config.trustedIssuers.length === 0) {
        throw new FolioError(
          FOLIO_STATUS.ERR_UNAUTHORIZED,
          'auth.trustedIssuers must contain at least one trusted issuer public key',
        );
      }
      if (typeof config.localPrivateKey !== 'string' || config.localPrivateKey.length !== 64) {
        throw new FolioError(
          FOLIO_STATUS.ERR_UNAUTHORIZED,
          'auth.localPrivateKey must be a 64-char hex Ed25519 private key',
        );
      }
      if (!config.localGrant || typeof config.localGrant !== 'object') {
        throw new FolioError(FOLIO_STATUS.ERR_UNAUTHORIZED, 'auth.localGrant is required');
      }

      this.mode = 'external-issuer';
      this.currentPolicyEpoch = config.policyEpoch;
      this.trustedIssuers = config.trustedIssuers.map((k) => k.toLowerCase());
      this.localPrivateKey = config.localPrivateKey;
      this.localPublicKey = config.localGrant.publicKey.toLowerCase();
      this.localActorId = config.localGrant.actor;
      this.localGrant = config.localGrant;
      this.localGrantsByScope = new Map();

      if (explicitActorId && explicitActorId !== this.localActorId) {
        throw new FolioError(
          FOLIO_STATUS.ERR_UNAUTHORIZED,
          `actorId '${explicitActorId}' does not match verified localGrant.actor '${this.localActorId}'`,
        );
      }

      this.validateExternalLocalGrant(this.localGrant);
      if (config.localGrants) {
        for (const [scopeName, scopedGrant] of Object.entries(config.localGrants)) {
          if (scopedGrant.actor !== this.localActorId) {
            throw new FolioError(
              FOLIO_STATUS.ERR_UNAUTHORIZED,
              `localGrants['${scopeName}'].actor does not match local actor`,
            );
          }
          this.validateExternalLocalGrant(scopedGrant);
          this.localGrantsByScope.set(scopeName, scopedGrant);
        }
      }
    } else {
      // Self-bootstrapped Tandem-authenticated peer key pinning mode (always uses FR Ed25519 signing)
      this.mode = 'tandem-peer-pinning';
      this.currentPolicyEpoch = 1;
      this.localGrantsByScope = new Map();
      const bindingKey = `${self.issuerId}|${self.accountId}|${self.networkId}|${self.appId}|${self.deviceId}|${self.instanceId}`;
      let identity: LocalIdentityRecord | null = store.getLocalIdentity(bindingKey);
      if (!identity) {
        const kp = nativeAuth.generateKeyPair();
        identity = {
          deviceId: self.deviceId,
          instanceId: self.instanceId,
          actor: kp.actor,
          publicKey: kp.publicKey.toLowerCase(),
          privateKey: kp.privateKey,
        };
        store.saveLocalIdentity(bindingKey, identity, now());
      }
      if (explicitActorId && explicitActorId !== identity.actor) {
        throw new FolioError(
          FOLIO_STATUS.ERR_UNAUTHORIZED,
          `actorId '${explicitActorId}' does not match local cryptographic actor '${identity.actor}'`,
        );
      }

      this.localPrivateKey = identity.privateKey;
      this.localPublicKey = identity.publicKey.toLowerCase();
      this.localActorId = identity.actor;
      this.trustedIssuers = [this.localPublicKey];
      this.localGrant = null;

      // Hydrate pinned peer public keys from SQLite
      for (const rec of store.loadTrustedPeerKeys()) {
        this.indexPinnedKey(rec);
      }
    }
  }

  get actorId(): string {
    return this.localActorId;
  }

  get publicKey(): string {
    return this.localPublicKey;
  }

  get policyEpoch(): number {
    return this.currentPolicyEpoch;
  }

  get policyVersion(): number {
    return this.policyVersionCounter;
  }

  get pinnedKeysVersion(): number {
    return this.pinnedKeysVersionCounter;
  }

  getCheckpointSigningMaterial(): { readonly signer: string; readonly privateKey: string } {
    return {
      signer: this.localPublicKey,
      privateKey: this.localPrivateKey,
    };
  }

  get hasConfiguredPeerPolicy(): boolean {
    return this.hasExplicitPeerGrants || this.authorizePeerFn !== undefined;
  }

  private indexPinnedKey(rec: PeerKeyRecord): void {
    const pub = rec.publicKey.toLowerCase();
    const prev = this.pinnedByDevice.get(rec.deviceId);
    const changed =
      !prev ||
      prev.publicKey !== pub ||
      prev.actor !== rec.actor ||
      prev.instanceId !== rec.instanceId;
    this.pinnedByDevice.set(rec.deviceId, { ...rec, publicKey: pub });
    this.pinnedByActor.set(rec.actor, rec.deviceId);
    this.pinnedByPubKey.set(pub, rec.deviceId);
    if (changed) {
      this.pinnedKeysVersionCounter += 1;
    }
  }

  onInvalidation(listener: (event: PolicyInvalidationEvent) => void): () => void {
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  private emitInvalidation(event: PolicyInvalidationEvent): void {
    for (const listener of [...this.invalidationListeners]) {
      try {
        listener(event);
      } catch {
        // isolate listener errors
      }
    }
  }

  private buildNativePolicy(
    scope: string,
    trustedIssuers: readonly string[],
    requiredOperation?: ReplicaOperation,
    policyEpoch: number = this.currentPolicyEpoch,
  ): NativeAuthPolicy {
    return {
      issuer: this.self.issuerId,
      tenant: this.self.accountId,
      app: this.self.appId,
      space: this.self.networkId,
      scope,
      policyEpoch,
      nowMs: this.now(),
      trustedIssuers,
      revokedActors: [...this.revokedActors],
      revokedGrantIds: [...this.revokedGrantIds],
      ...(requiredOperation ? { requiredOperation } : {}),
    };
  }

  private validateExternalLocalGrant(grant: SignedGrant): void {
    if (
      grant.issuer !== this.self.issuerId ||
      grant.tenant !== this.self.accountId ||
      grant.app !== this.self.appId ||
      grant.space !== this.self.networkId
    ) {
      throw new FolioError(
        FOLIO_STATUS.ERR_UNAUTHORIZED,
        'localGrant space binding does not match verified network.self identity',
      );
    }
    if (grant.deviceId !== this.self.deviceId) {
      throw new FolioError(
        FOLIO_STATUS.ERR_UNAUTHORIZED,
        `localGrant.deviceId '${grant.deviceId}' does not match network.self.deviceId '${this.self.deviceId}'`,
      );
    }
    if (!Array.isArray(grant.scopes) || grant.scopes.length === 0) {
      throw new FolioError(FOLIO_STATUS.ERR_UNAUTHORIZED, 'localGrant must authorize at least one scope');
    }

    const check = this.nativeAuth.verifyGrant(
      grant,
      this.buildNativePolicy(grant.scopes[0]!, this.trustedIssuers),
    );
    if (!check.valid) {
      throw new FolioError(
        FOLIO_STATUS.ERR_UNAUTHORIZED,
        `localGrant verification failed (${check.code ?? 'unauthorized'}): ${check.reason ?? 'invalid grant'}`,
        { code: check.code, reason: check.reason },
      );
    }
  }

  private issueSelfSignedDeviceGrant(scope: string): SignedGrant {
    return this.nativeAuth.issueGrant(
      {
        issuer: this.self.issuerId,
        tenant: this.self.accountId,
        app: this.self.appId,
        space: this.self.networkId,
        scopes: [scope],
        actor: this.localActorId,
        publicKey: this.localPublicKey,
        deviceId: this.self.deviceId,
        operations: ['read', 'write', 'forward'],
        policyEpoch: this.currentPolicyEpoch,
        expiresAt: this.now() + SELF_GRANT_TTL_MS,
      },
      this.localPrivateKey,
    );
  }

  private issuePeerAttestation(subject: PeerKeyRecord): PeerKeyAttestation {
    const grant = this.nativeAuth.issueGrant(
      {
        issuer: this.self.issuerId,
        tenant: this.self.accountId,
        app: this.self.appId,
        space: this.self.networkId,
        scopes: [ATTESTATION_SCOPE],
        actor: subject.actor,
        publicKey: subject.publicKey,
        deviceId: subject.deviceId,
        operations: ['write', 'forward'],
        policyEpoch: this.currentPolicyEpoch,
        expiresAt: this.now() + SELF_GRANT_TTL_MS,
      },
      this.localPrivateKey,
    );
    return {
      issuerId: this.self.issuerId,
      accountId: this.self.accountId,
      networkId: this.self.networkId,
      appId: this.self.appId,
      subjectDeviceId: subject.deviceId,
      subjectInstanceId: subject.instanceId,
      subjectActor: subject.actor,
      subjectPublicKey: subject.publicKey,
      attestorDeviceId: this.self.deviceId,
      attestorActor: this.localActorId,
      attestorPublicKey: this.localPublicKey,
      policyEpoch: this.currentPolicyEpoch,
      issuedAt: this.now(),
      grant,
    };
  }

  buildHelloIdentity(recipientDeviceId?: string): HelloIdentityPayload {
    const grant = this.issueSelfSignedDeviceGrant(IDENTITY_PROOF_SCOPE);
    const attestations: PeerKeyAttestation[] = [];
    if (this.mode === 'tandem-peer-pinning') {
      for (const rec of this.pinnedByDevice.values()) {
        if (rec.deviceId === recipientDeviceId) continue;
        if (this.revokedDeviceIds.has(rec.deviceId) || this.revokedActors.has(rec.actor)) continue;
        // Re-sign attestation for directly pinned peers (or pass through verified existing attestation)
        if (rec.attestedByDeviceId === this.self.deviceId) {
          attestations.push(this.issuePeerAttestation(rec));
        } else if (rec.attestation) {
          attestations.push(rec.attestation);
        }
      }
    }
    return {
      deviceId: this.self.deviceId,
      instanceId: this.self.instanceId,
      actor: this.localActorId,
      publicKey: this.localPublicKey,
      grant,
      ...(attestations.length > 0 ? { attestations } : {}),
    };
  }

  hasPinnedDeviceKey(deviceId: string): boolean {
    if (this.mode === 'external-issuer') return true;
    return this.pinnedByDevice.has(deviceId);
  }

  trustsCheckpoint(scope: string, signer: string): boolean {
    if (signer === this.localPublicKey) return !this.revokedActors.has(this.localActorId);
    if (this.mode === 'external-issuer') return this.trustedIssuers.includes(signer);
    const deviceId = this.pinnedByPubKey.get(signer);
    const key = deviceId && this.pinnedByDevice.get(deviceId);
    if (!key || key.publicKey !== signer || this.revokedActors.has(key.actor)) return false;
    const author = { ...this.self, deviceId: key.deviceId, instanceId: key.instanceId };
    return this.canPeerAccess(author, scope, 'checkpoint', 'outbound') &&
      this.canPeerAccess(author, scope, 'write', 'outbound');
  }

  canSupplyCheckpoint(principal: Identity, scope: string, signer: string): boolean {
    const authorDevice = this.pinnedByPubKey.get(signer);
    return this.canPeerAccess(principal, scope, authorDevice === principal.deviceId ? 'write' : 'forward', 'outbound');
  }

  /**
   * Verifies and pins a peer's Ed25519 public key exchanged over the mutually authenticated
   * Tandem Network channel (/v1/hello). Prevents key substitution and actor/device spoofing.
   */
  verifyAndPinHelloIdentity(peerPrincipal: Identity, rawPayload: unknown): AuthVerifyResult {
    if (this.mode === 'external-issuer') {
      return { valid: true };
    }
    if (!sameSpace(this.self, peerPrincipal) || this.isPeerRevoked(peerPrincipal)) {
      return { valid: false, code: 'unauthorized', reason: 'peer unauthorized or revoked' };
    }
    if (!isRecord(rawPayload)) {
      return { valid: false, code: 'missing_signature', reason: 'hello missing peer identity proof' };
    }
    const deviceId = typeof rawPayload.deviceId === 'string' ? rawPayload.deviceId : '';
    const instanceId = typeof rawPayload.instanceId === 'string' ? rawPayload.instanceId : '';
    const actor = typeof rawPayload.actor === 'string' ? rawPayload.actor : '';
    const publicKey = typeof rawPayload.publicKey === 'string' ? rawPayload.publicKey.toLowerCase() : '';
    const grant = rawPayload.grant as SignedGrant | undefined;

    // Must bind strictly to Tandem-verified transport principal (never trust self-reported deviceId)
    if (deviceId !== peerPrincipal.deviceId || instanceId !== peerPrincipal.instanceId) {
      return { valid: false, code: 'identity_mismatch', reason: 'hello identity does not match Tandem principal' };
    }
    if (!actor || publicKey.length !== 64 || !grant || !isRecord(grant)) {
      return { valid: false, code: 'missing_signature', reason: 'hello missing valid public key or self-signed grant' };
    }
    if (actor === this.localActorId || publicKey === this.localPublicKey) {
      return { valid: false, code: 'key_collision', reason: 'peer attempted to reuse local device key' };
    }
    if (
      grant.deviceId !== peerPrincipal.deviceId ||
      grant.actor !== actor ||
      grant.publicKey.toLowerCase() !== publicKey ||
      grant.signer.toLowerCase() !== publicKey
    ) {
      return { valid: false, code: 'actor_mismatch', reason: 'hello grant binding does not match peer identity' };
    }

    // Cryptographically verify peer possesses the private key corresponding to `publicKey`
    const check = this.nativeAuth.verifyGrant(
      grant,
      this.buildNativePolicy(IDENTITY_PROOF_SCOPE, [publicKey], undefined, grant.policyEpoch),
    );
    if (!check.valid) {
      return {
        valid: false,
        code: check.code ?? 'invalid_signature',
        reason: check.reason ?? 'peer hello Ed25519 self-proof invalid',
      };
    }

    // Strict anti-spoofing pin check
    const existingForDevice = this.pinnedByDevice.get(deviceId);
    if (existingForDevice) {
      if (existingForDevice.publicKey !== publicKey || existingForDevice.actor !== actor) {
        return {
          valid: false,
          code: 'key_mismatch',
          reason: `peer device '${deviceId}' presented a different public key than previously pinned`,
        };
      }
    }
    const existingOwnerOfKey = this.pinnedByPubKey.get(publicKey);
    if (existingOwnerOfKey && existingOwnerOfKey !== deviceId) {
      return {
        valid: false,
        code: 'key_collision',
        reason: `public key already pinned to device '${existingOwnerOfKey}'`,
      };
    }
    const existingOwnerOfActor = this.pinnedByActor.get(actor);
    if (existingOwnerOfActor && existingOwnerOfActor !== deviceId) {
      return {
        valid: false,
        code: 'key_collision',
        reason: `actor '${actor}' already pinned to device '${existingOwnerOfActor}'`,
      };
    }

    const pinnedRecord: PeerKeyRecord = {
      deviceId,
      instanceId,
      actor,
      publicKey,
      attestedByDeviceId: this.self.deviceId,
      policyEpoch: this.currentPolicyEpoch,
      verifiedAt: this.now(),
    };
    this.indexPinnedKey(pinnedRecord);
    this.store.saveTrustedPeerKey(pinnedRecord);

    // Process verified relay attestations for 3-hop forwarding (only from this directly authenticated peer)
    if (Array.isArray(rawPayload.attestations)) {
      for (const rawAtt of rawPayload.attestations) {
        this.tryAcceptPeerAttestation(peerPrincipal, publicKey, rawAtt);
      }
    }

    return { valid: true };
  }

  private tryAcceptPeerAttestation(
    attestorPrincipal: Identity,
    attestorPubKey: string,
    rawAtt: unknown,
  ): void {
    if (!isRecord(rawAtt)) return;
    const subjectDeviceId = typeof rawAtt.subjectDeviceId === 'string' ? rawAtt.subjectDeviceId : '';
    const subjectInstanceId = typeof rawAtt.subjectInstanceId === 'string' ? rawAtt.subjectInstanceId : '';
    const subjectActor = typeof rawAtt.subjectActor === 'string' ? rawAtt.subjectActor : '';
    const subjectPublicKey =
      typeof rawAtt.subjectPublicKey === 'string' ? rawAtt.subjectPublicKey.toLowerCase() : '';
    const attestorDeviceId = typeof rawAtt.attestorDeviceId === 'string' ? rawAtt.attestorDeviceId : '';
    const grant = rawAtt.grant as SignedGrant | undefined;

    if (
      !subjectDeviceId ||
      !subjectActor ||
      subjectPublicKey.length !== 64 ||
      attestorDeviceId !== attestorPrincipal.deviceId ||
      subjectDeviceId === attestorPrincipal.deviceId ||
      subjectDeviceId === this.self.deviceId ||
      subjectPublicKey === this.localPublicKey ||
      subjectPublicKey === attestorPubKey ||
      this.revokedDeviceIds.has(subjectDeviceId) ||
      this.revokedActors.has(subjectActor) ||
      !grant ||
      !isRecord(grant)
    ) {
      return;
    }

    if (
      grant.deviceId !== subjectDeviceId ||
      grant.actor !== subjectActor ||
      grant.publicKey.toLowerCase() !== subjectPublicKey ||
      grant.signer.toLowerCase() !== attestorPubKey
    ) {
      return;
    }

    // Verify attestation grant was genuinely signed by the directly authenticated attestor's pinned key
    const check = this.nativeAuth.verifyGrant(
      grant,
      this.buildNativePolicy(ATTESTATION_SCOPE, [attestorPubKey], undefined, grant.policyEpoch),
    );
    if (!check.valid) return;

    // Never overwrite a conflicting existing pin
    const existing = this.pinnedByDevice.get(subjectDeviceId);
    if (existing) {
      if (existing.publicKey !== subjectPublicKey || existing.actor !== subjectActor) return;
      return;
    }
    if (this.pinnedByPubKey.has(subjectPublicKey) || this.pinnedByActor.has(subjectActor)) return;

    const record: PeerKeyRecord = {
      deviceId: subjectDeviceId,
      instanceId: subjectInstanceId,
      actor: subjectActor,
      publicKey: subjectPublicKey,
      attestedByDeviceId: attestorPrincipal.deviceId,
      policyEpoch: this.currentPolicyEpoch,
      verifiedAt: this.now(),
      attestation: rawAtt as unknown as PeerKeyAttestation,
    };
    this.indexPinnedKey(record);
    this.store.saveTrustedPeerKey(record);
  }

  isPeerRevoked(principal: Pick<Identity, 'deviceId' | 'instanceId'>): boolean {
    return this.revokedDeviceIds.has(principal.deviceId) || this.revokedInstanceIds.has(principal.instanceId);
  }

  isSameSpace(principal: Identity): boolean {
    return sameSpace(this.self, principal);
  }

  resolveOfferPrincipal(offer: Offer): Identity | null {
    if (this.resolveOfferPrincipalFn) {
      const resolved = this.resolveOfferPrincipalFn(offer);
      if (!resolved || !sameSpace(this.self, resolved)) return null;
      return resolved;
    }
    const meta = offer.metadata;
    if (
      (typeof meta.issuerId === 'string' && meta.issuerId !== this.self.issuerId) ||
      (typeof meta.accountId === 'string' && meta.accountId !== this.self.accountId) ||
      (typeof meta.networkId === 'string' && meta.networkId !== this.self.networkId) ||
      (typeof meta.appId === 'string' && meta.appId !== this.self.appId)
    ) {
      return null;
    }
    if (!offer.deviceId || !offer.instanceId) return null;
    return {
      issuerId: this.self.issuerId,
      accountId: this.self.accountId,
      networkId: this.self.networkId,
      appId: this.self.appId,
      deviceId: offer.deviceId,
      instanceId: offer.instanceId,
    };
  }

  canPeerAccess(
    principal: Identity,
    scope: string,
    operation: ReplicaOperation,
    direction: 'inbound' | 'outbound',
  ): boolean {
    if (!sameSpace(this.self, principal)) return false;
    if (this.isPeerRevoked(principal)) return false;

    // Fail-closed: if neither explicit peerGrants nor authorizePeer was provided, deny all peers
    if (!this.hasConfiguredPeerPolicy) return false;

    if (this.hasExplicitPeerGrants) {
      const matchedRule = this.peerGrants.some(
        (rule) =>
          rule.deviceId === principal.deviceId &&
          (rule.instanceId === undefined || rule.instanceId === principal.instanceId) &&
          scopeMatchesRule(rule.scopes, scope) &&
          rule.operations.includes(operation),
      );
      if (!matchedRule) return false;
    }

    if (this.authorizePeerFn) {
      return Boolean(this.authorizePeerFn(principal, scope, operation, direction));
    }
    return true;
  }

  /** Checks whether a peer has at least one matching static peerGrant rule (ignoring scope) when peerGrants is configured. */
  passesBasePeerGate(principal: Identity): boolean {
    if (!sameSpace(this.self, principal)) return false;
    if (this.isPeerRevoked(principal)) return false;
    if (!this.hasConfiguredPeerPolicy) return false;
    if (this.hasExplicitPeerGrants) {
      const matched = this.peerGrants.some(
        (rule) =>
          rule.deviceId === principal.deviceId &&
          (rule.instanceId === undefined || rule.instanceId === principal.instanceId) &&
          rule.scopes.length > 0 &&
          rule.operations.length > 0,
      );
      if (!matched) return false;
    }
    return true;
  }

  get isDynamicAuthorizePeerOnly(): boolean {
    return !this.hasExplicitPeerGrants && this.authorizePeerFn !== undefined;
  }

  getPeerAuthorizedScopePlan(
    principal: Identity,
    candidateScopes: readonly string[],
    operations: readonly ReplicaOperation[],
    direction: 'inbound' | 'outbound',
  ): { readonly allowedScopes: readonly string[]; readonly hasWildcard: boolean } {
    if (!this.passesBasePeerGate(principal)) {
      return { allowedScopes: [], hasWildcard: false };
    }

    let hasWildcard = false;
    const explicit = new Set<string>();
    if (this.hasExplicitPeerGrants) {
      for (const rule of this.peerGrants) {
        if (rule.deviceId !== principal.deviceId) continue;
        if (rule.instanceId !== undefined && rule.instanceId !== principal.instanceId) continue;
        if (!operations.some((op) => rule.operations.includes(op))) continue;
        for (const s of rule.scopes) {
          if (s === '*') hasWildcard = true;
          else explicit.add(s);
        }
      }
    }

    const scopePool = new Set<string>([...explicit, ...candidateScopes]);
    const allowed: string[] = [];
    for (const scope of [...scopePool].sort()) {
      if (operations.some((op) => this.canPeerAccess(principal, scope, op, direction))) {
        allowed.push(scope);
      }
    }
    return { allowedScopes: allowed, hasWildcard };
  }

  /** Verifies local write authorization and cryptographically signs an Op via FR native folio_auth_sign. */
  signLocalOp(scope: string, op: FolioOp): SignedEnvelope {
    if (this.revokedDeviceIds.has(this.self.deviceId) || this.revokedActors.has(this.localActorId)) {
      throw new FolioError(FOLIO_STATUS.ERR_UNAUTHORIZED, 'local actor or device has been revoked');
    }

    let grantToUse: SignedGrant;
    if (this.mode === 'external-issuer') {
      grantToUse = this.localGrantsByScope.get(scope) ?? this.localGrant!;
      const check = this.nativeAuth.verifyGrant(
        grantToUse,
        this.buildNativePolicy(scope, this.trustedIssuers, 'write'),
      );
      if (!check.valid) {
        throw new FolioError(
          FOLIO_STATUS.ERR_UNAUTHORIZED,
          `local actor not authorized to write scope '${scope}' (${check.code ?? 'unauthorized'}): ${check.reason ?? ''}`,
          { code: check.code, reason: check.reason },
        );
      }
    } else {
      grantToUse = this.issueSelfSignedDeviceGrant(scope);
    }

    return this.nativeAuth.signEnvelope(
      {
        scope,
        formatEpoch: 1,
        policyEpoch: this.currentPolicyEpoch,
        grant: grantToUse,
        op,
      },
      this.localPrivateKey,
    );
  }

  /**
   * Verifies both the transport peer's right (write vs forward) AND the original author's
   * cryptographic SignedGrant + SignedEnvelope signature via native FR folio_auth_verify.
   * Never trusts self-reported origin fields.
   */
  verifyIncomingEnvelope(
    envelope: SignedEnvelope,
    peerPrincipal: Identity,
    scope: string,
    direction: 'inbound' | 'outbound',
  ): AuthVerifyResult {
    if (!sameSpace(this.self, peerPrincipal)) {
      return { valid: false, code: 'unauthorized', reason: 'peer space mismatch' };
    }
    if (this.isPeerRevoked(peerPrincipal)) {
      return { valid: false, code: 'revoked', reason: 'transport peer has been revoked' };
    }
    if (!isSignedEnvelopeShape(envelope)) {
      return { valid: false, code: 'missing_signature', reason: 'envelope missing required grant or Ed25519 signature' };
    }

    const authorDeviceId = envelope.grant.deviceId;
    if (!authorDeviceId) {
      return { valid: false, code: 'invalid_grant', reason: 'author grant missing deviceId binding' };
    }
    if (this.revokedDeviceIds.has(authorDeviceId)) {
      return { valid: false, code: 'revoked', reason: `original author device '${authorDeviceId}' has been revoked` };
    }
    if (this.revokedActors.has(envelope.grant.actor)) {
      return { valid: false, code: 'revoked', reason: `original author actor '${envelope.grant.actor}' has been revoked` };
    }

    // Distinguish direct authorship vs 3-node forwarding using transport-verified peerPrincipal.deviceId
    const isForwarded = authorDeviceId !== peerPrincipal.deviceId;
    if (isForwarded) {
      if (!this.canPeerAccess(peerPrincipal, scope, 'forward', direction)) {
        return {
          valid: false,
          code: 'forward_unauthorized',
          reason: `peer device '${peerPrincipal.deviceId}' is not authorized to forward envelopes for scope '${scope}'`,
        };
      }
    } else if (!this.canPeerAccess(peerPrincipal, scope, 'write', direction)) {
      return {
        valid: false,
        code: 'unauthorized',
        reason: `peer device '${peerPrincipal.deviceId}' is not authorized to write scope '${scope}'`,
      };
    }

    if (this.mode === 'external-issuer') {
      return this.nativeAuth.verifyEnvelope(
        envelope,
        this.buildNativePolicy(scope, this.trustedIssuers, 'write'),
      );
    }

    // Self-bootstrapped Tandem-authenticated peer key pinning verification:
    // 1. Original author's public key must be pinned (or self if bounced back)
    let expectedPubKey: string;
    let expectedActor: string;
    if (authorDeviceId === this.self.deviceId) {
      expectedPubKey = this.localPublicKey;
      expectedActor = this.localActorId;
    } else {
      const pinned = this.pinnedByDevice.get(authorDeviceId);
      if (!pinned) {
        return {
          valid: false,
          code: 'untrusted_issuer',
          reason: `original author device '${authorDeviceId}' has no pinned public key`,
        };
      }
      expectedPubKey = pinned.publicKey;
      expectedActor = pinned.actor;

      // For 3-hop forwarded ops in peer-pinning mode, also enforce per-device/scope authorization on the original author
      if (isForwarded) {
        const authorPrincipal: Identity = {
          ...this.self,
          deviceId: authorDeviceId,
          instanceId: pinned.instanceId || authorDeviceId,
        };
        if (!this.canPeerAccess(authorPrincipal, scope, 'write', direction)) {
          return {
            valid: false,
            code: 'author_unauthorized',
            reason: `original author device '${authorDeviceId}' is not authorized to write scope '${scope}'`,
          };
        }
      }
    }

    if (
      envelope.grant.actor !== expectedActor ||
      envelope.grant.publicKey.toLowerCase() !== expectedPubKey ||
      envelope.grant.signer.toLowerCase() !== expectedPubKey
    ) {
      return {
        valid: false,
        code: 'actor_mismatch',
        reason: `envelope grant key/actor does not match pinned record for device '${authorDeviceId}'`,
      };
    }

    return this.nativeAuth.verifyEnvelope(
      envelope,
      this.buildNativePolicy(scope, [expectedPubKey], 'write'),
    );
  }

  /**
   * Synchronously aborts in-flight syncs for `deviceId` only, without blacklisting the device
   * in `revokedDeviceIds` or disrupting other peers. Subsequent syncs re-evaluate dynamic policy.
   */
  invalidatePeerAccess(deviceId: string): void {
    if (!deviceId) return;
    this.policyVersionCounter += 1;
    this.emitInvalidation({ deviceIds: [deviceId] });
  }

  revokePeer(target: RevokePeerTarget, options?: { readonly policyEpoch?: number }): void {
    if (options?.policyEpoch !== undefined) {
      if (!Number.isInteger(options.policyEpoch) || options.policyEpoch < this.currentPolicyEpoch) {
        throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG, 'policyEpoch must be monotonic');
      }
      this.currentPolicyEpoch = options.policyEpoch;
    }
    this.policyVersionCounter += 1;
    let pinVisibilityChanged = false;
    if (target.deviceId) {
      this.revokedDeviceIds.add(target.deviceId);
      const pinned = this.pinnedByDevice.get(target.deviceId);
      if (pinned) {
        this.revokedActors.add(pinned.actor);
        pinVisibilityChanged = true;
      }
    }
    if (target.instanceId) this.revokedInstanceIds.add(target.instanceId);
    if (target.actorId) {
      this.revokedActors.add(target.actorId);
      if (this.pinnedByActor.has(target.actorId)) {
        pinVisibilityChanged = true;
      }
    }
    if (target.grantId) this.revokedGrantIds.add(target.grantId);
    if (pinVisibilityChanged) {
      this.pinnedKeysVersionCounter += 1;
    }

    this.emitInvalidation({
      ...(target.deviceId ? { deviceIds: [target.deviceId] } : {}),
      ...(target.instanceId ? { instanceIds: [target.instanceId] } : {}),
      ...(target.actorId ? { actorIds: [target.actorId] } : {}),
      ...(options?.policyEpoch !== undefined ? { all: true } : {}),
    });
  }

  grantPeerAccess(
    rule: PeerAccessRule,
    options?: { readonly policyEpoch?: number; readonly localGrant?: SignedGrant },
  ): void {
    if (options?.policyEpoch !== undefined) {
      if (!Number.isInteger(options.policyEpoch) || options.policyEpoch < this.currentPolicyEpoch) {
        throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG, 'policyEpoch must be monotonic');
      }
      this.currentPolicyEpoch = options.policyEpoch;
    }
    if (options?.localGrant) {
      if (this.mode === 'external-issuer') {
        this.validateExternalLocalGrant(options.localGrant);
      }
      this.localGrant = options.localGrant;
    }

    this.policyVersionCounter += 1;
    const wasRevoked = this.revokedDeviceIds.delete(rule.deviceId);
    const pinned = this.pinnedByDevice.get(rule.deviceId);
    if (pinned) {
      const actorUnrevoked = this.revokedActors.delete(pinned.actor);
      if (wasRevoked || actorUnrevoked) {
        this.pinnedKeysVersionCounter += 1;
      }
    }
    if (rule.instanceId) {
      this.revokedInstanceIds.delete(rule.instanceId);
    }

    this.hasExplicitPeerGrants = true;
    const idx = this.peerGrants.findIndex(
      (r) => r.deviceId === rule.deviceId && r.instanceId === rule.instanceId,
    );
    if (idx >= 0) {
      const prev = this.peerGrants[idx]!;
      this.peerGrants[idx] = {
        deviceId: rule.deviceId,
        ...(rule.instanceId !== undefined ? { instanceId: rule.instanceId } : {}),
        scopes: [...new Set([...prev.scopes, ...rule.scopes])],
        operations: [...new Set([...prev.operations, ...rule.operations])],
      };
    } else {
      this.peerGrants.push({
        deviceId: rule.deviceId,
        ...(rule.instanceId !== undefined ? { instanceId: rule.instanceId } : {}),
        scopes: [...rule.scopes],
        operations: [...rule.operations],
      });
    }
  }

  updateAuthPolicy(patch: AuthPolicyPatch): void {
    let epochChanged = false;
    if (patch.policyEpoch !== undefined) {
      if (!Number.isInteger(patch.policyEpoch) || patch.policyEpoch < this.currentPolicyEpoch) {
        throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG, 'policyEpoch must be monotonic');
      }
      epochChanged = patch.policyEpoch !== this.currentPolicyEpoch;
      this.currentPolicyEpoch = patch.policyEpoch;
    }
    this.policyVersionCounter += 1;
    if (patch.trustedIssuers !== undefined) {
      if (patch.trustedIssuers.length === 0) {
        throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG, 'trustedIssuers cannot be empty');
      }
      this.trustedIssuers = patch.trustedIssuers.map((k) => k.toLowerCase());
    }
    if (patch.revokedDeviceIds !== undefined) {
      this.revokedDeviceIds.clear();
      for (const id of patch.revokedDeviceIds) this.revokedDeviceIds.add(id);
      this.pinnedKeysVersionCounter += 1;
    }
    if (patch.revokedInstanceIds !== undefined) {
      this.revokedInstanceIds.clear();
      for (const id of patch.revokedInstanceIds) this.revokedInstanceIds.add(id);
    }
    if (patch.revokedActors !== undefined) {
      this.revokedActors.clear();
      for (const id of patch.revokedActors) this.revokedActors.add(id);
      this.pinnedKeysVersionCounter += 1;
    }
    if (patch.revokedGrantIds !== undefined) {
      this.revokedGrantIds.clear();
      for (const id of patch.revokedGrantIds) this.revokedGrantIds.add(id);
    }
    if (patch.peerGrants !== undefined) {
      this.peerGrants = [...patch.peerGrants];
      this.hasExplicitPeerGrants = true;
    }
    if (patch.authorizePeer !== undefined) {
      const a = patch.authorizePeer;
      this.authorizePeerFn = (principal, scope, op, dir) =>
        Boolean(a(principal, scope, op ?? 'read', dir ?? 'inbound'));
    }
    if (patch.localGrant !== undefined) {
      if (this.mode === 'external-issuer') {
        this.validateExternalLocalGrant(patch.localGrant);
      }
      this.localGrant = patch.localGrant;
    }

    this.emitInvalidation({
      all: epochChanged || patch.peerGrants !== undefined || patch.authorizePeer !== undefined,
      deviceIds: [...this.revokedDeviceIds],
      instanceIds: [...this.revokedInstanceIds],
      actorIds: [...this.revokedActors],
    });
  }
}
