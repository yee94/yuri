import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  type KeyObject,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex, validateSecretRef } from './schema.ts';
import type {
  DeviceRole,
  EncryptedSecretGrant,
  SecretDeviceGrantInput,
  SecretGrantRecord,
  SecretMetadata,
} from './types.ts';

interface StoredDeviceKey {
  readonly alg: 'x25519-spki';
  readonly publicKeySpki: string;
  readonly fingerprint: string;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
  readonly createdAt: number;
}

interface StoredSecretEntry {
  readonly secretRef: string;
  readonly purpose: string;
  readonly credentialVersion: number;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
  readonly bindingHash?: string;
  readonly source?: 'local' | 'grant';
  readonly issuerDeviceId?: string;
  readonly grantId?: string;
  readonly expiresAt?: number;
  readonly updatedAt: number;
}

interface StoredGrantRecord extends SecretGrantRecord {
  readonly targetPublicKey?: string;
}

interface StoredKnownPeerKey {
  readonly publicKeySpki: string;
  readonly fingerprint: string;
  readonly seenAt: number;
}

interface StoredVault {
  readonly version: 1;
  deviceKey?: StoredDeviceKey;
  readonly entries: Record<string, StoredSecretEntry>;
  readonly grants: Record<string, Record<string, StoredGrantRecord>>;
  readonly revokedGrantIds: Record<string, number>;
  readonly knownPeerKeys: Record<string, StoredKnownPeerKey>;
}

export interface VerifiedDeviceKey {
  readonly publicKeySpki: string;
  readonly fingerprint: string;
}

export interface SecretVaultOptions {
  readonly secretsDir: string;
  readonly role: DeviceRole;
  readonly accountId: string;
  readonly appId: string;
  readonly deviceId: string;
  readonly networkId?: string;
  readonly masterKey?: Uint8Array;
  readonly now?: () => number;
}

export function parseX25519PublicKey(
  publicKeySpkiBase64: string,
  expectedFingerprint?: string,
): { readonly keyObject: KeyObject; readonly publicKeySpki: string; readonly fingerprint: string } {
  if (typeof publicKeySpkiBase64 !== 'string' || publicKeySpkiBase64.length < 32 || publicKeySpkiBase64.length > 256) {
    throw new Error('Invalid X25519 public key encoding');
  }
  const raw = Buffer.from(publicKeySpkiBase64, 'base64');
  const keyObject = createPublicKey({ key: raw, format: 'der', type: 'spki' });
  if (keyObject.asymmetricKeyType !== 'x25519') {
    throw new Error(`Unsupported device key type: ${keyObject.asymmetricKeyType ?? 'unknown'}`);
  }
  const canonicalDer = keyObject.export({ format: 'der', type: 'spki' }) as Buffer;
  const fingerprint = sha256Hex(canonicalDer).slice(0, 32);
  if (expectedFingerprint && expectedFingerprint !== fingerprint) {
    throw new Error('Device public key fingerprint mismatch');
  }
  return {
    keyObject,
    publicKeySpki: canonicalDer.toString('base64'),
    fingerprint,
  };
}

function derivePurposeKey(masterKey: Uint8Array, salt: string, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', masterKey, Buffer.from(salt, 'utf8'), Buffer.from(info, 'utf8'), 32));
}

function encryptAesGcm(key: Buffer, plaintext: string, aad: string): { iv: string; tag: string; ciphertext: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

function decryptAesGcm(
  key: Buffer,
  payload: { iv: string; tag: string; ciphertext: string },
  aad: string,
): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

function writePrivateAtomic(filePath: string, content: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function urlMatchesApprovedBinding(baseURL: string, targetUrl: string): boolean {
  let base: URL;
  let target: URL;
  try {
    base = new URL(baseURL);
    target = new URL(targetUrl);
  } catch {
    return false;
  }
  if (base.origin !== target.origin) return false;
  const basePath = base.pathname.replace(/\/+$/, '');
  const targetPath = target.pathname.replace(/\/+$/, '');
  if (!basePath) return true;
  return targetPath === basePath || targetPath.startsWith(`${basePath}/`);
}

function toPublicGrantRecord(record: StoredGrantRecord): SecretGrantRecord {
  const { targetPublicKey: _ignored, ...pub } = record;
  return pub;
}

export function createPurposeIsolatedSecretStore(options: SecretVaultOptions) {
  const vaultPath = path.join(options.secretsDir, 'vault.json');
  const masterKeyPath = path.join(options.secretsDir, '.master.key');
  const salt = `${options.accountId}:${options.appId}`;
  const networkScopeSalt = `${options.accountId}:${options.appId}:${options.networkId ?? ''}`;
  const now = options.now ?? (() => Date.now());

  const loadOrCreateMasterKey = (): Uint8Array => {
    if (options.masterKey && options.masterKey.byteLength >= 32) {
      return options.masterKey;
    }
    try {
      const existing = fs.readFileSync(masterKeyPath);
      if (existing.byteLength === 32) return existing;
    } catch {
      // Create new local master key below.
    }
    const fresh = randomBytes(32);
    writePrivateAtomic(masterKeyPath, fresh);
    return fresh;
  };

  let masterKey: Uint8Array | null = null;
  const getMasterKey = (): Uint8Array => {
    if (!masterKey) masterKey = loadOrCreateMasterKey();
    return masterKey;
  };

  const readVault = (): StoredVault => {
    try {
      const parsed = JSON.parse(fs.readFileSync(vaultPath, 'utf8')) as Partial<StoredVault>;
      if (parsed && parsed.version === 1 && parsed.entries && parsed.grants) {
        const normalizedGrants: Record<string, Record<string, StoredGrantRecord>> = {};
        for (const [ref, devMap] of Object.entries(parsed.grants)) {
          normalizedGrants[ref] = {};
          for (const [devId, g] of Object.entries(devMap ?? {})) {
            normalizedGrants[ref]![devId] = {
              ...g,
              grantId: typeof g.grantId === 'string' && g.grantId ? g.grantId : randomUUID(),
            };
          }
        }
        return {
          version: 1,
          ...(parsed.deviceKey ? { deviceKey: parsed.deviceKey } : {}),
          entries: { ...parsed.entries },
          grants: normalizedGrants,
          revokedGrantIds: { ...(parsed.revokedGrantIds ?? {}) },
          knownPeerKeys: { ...(parsed.knownPeerKeys ?? {}) },
        };
      }
    } catch {
      // Missing or unreadable starts empty.
    }
    return { version: 1, entries: {}, grants: {}, revokedGrantIds: {}, knownPeerKeys: {} };
  };

  const vault: StoredVault = readVault();

  const persist = () => {
    writePrivateAtomic(vaultPath, JSON.stringify(vault, null, 2));
  };

  const localKey = (purpose: string) =>
    derivePurposeKey(getMasterKey(), salt, `yuri-secret:local:${purpose}`);

  const deviceKeyAad = `device-x25519\0${options.deviceId}\0${salt}`;

  let cachedDeviceKeyPair: {
    readonly publicKeySpki: string;
    readonly fingerprint: string;
    readonly privateKey: KeyObject;
  } | null = null;

  const ensureDeviceKeyPair = () => {
    if (options.role === 'mobile') return null;
    if (cachedDeviceKeyPair) return cachedDeviceKeyPair;
    if (vault.deviceKey && vault.deviceKey.alg === 'x25519-spki') {
      try {
        const pkcs8Base64 = decryptAesGcm(localKey('device-x25519'), vault.deviceKey, deviceKeyAad);
        const privateKey = createPrivateKey({
          key: Buffer.from(pkcs8Base64, 'base64'),
          format: 'der',
          type: 'pkcs8',
        });
        const parsedPub = parseX25519PublicKey(vault.deviceKey.publicKeySpki, vault.deviceKey.fingerprint);
        if (privateKey.asymmetricKeyType === 'x25519') {
          cachedDeviceKeyPair = {
            publicKeySpki: parsedPub.publicKeySpki,
            fingerprint: parsedPub.fingerprint,
            privateKey,
          };
          return cachedDeviceKeyPair;
        }
      } catch {
        // Regenerate if local master key changed or vault entry corrupted.
      }
    }
    const generated = generateKeyPairSync('x25519');
    const pubDer = generated.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
    const privDer = generated.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
    const publicKeySpki = pubDer.toString('base64');
    const fingerprint = sha256Hex(pubDer).slice(0, 32);
    const encryptedPriv = encryptAesGcm(localKey('device-x25519'), privDer.toString('base64'), deviceKeyAad);
    vault.deviceKey = {
      alg: 'x25519-spki',
      publicKeySpki,
      fingerprint,
      ...encryptedPriv,
      createdAt: now(),
    };
    persist();
    cachedDeviceKeyPair = {
      publicKeySpki,
      fingerprint,
      privateKey: generated.privateKey,
    };
    return cachedDeviceKeyPair;
  };

  // Eagerly initialize persistent X25519 device keypair on full nodes so Tandem offer can publish it immediately.
  const initialDeviceKey = ensureDeviceKeyPair();

  const deriveEnvelopeWrapKey = (
    sharedSecret: Buffer,
    params: {
      readonly grantId: string;
      readonly issuerDeviceId: string;
      readonly targetDeviceId: string;
      readonly targetKeyFingerprint: string;
      readonly secretRef: string;
      readonly purpose: string;
      readonly credentialVersion: number;
      readonly bindingHash: string;
    },
  ): Buffer => {
    const info = [
      'yuri-secret-grant:v2',
      params.issuerDeviceId,
      params.targetDeviceId,
      params.targetKeyFingerprint,
      params.secretRef,
      params.purpose,
      String(params.credentialVersion),
      params.bindingHash,
    ].join(':');
    return Buffer.from(
      hkdfSync(
        'sha256',
        sharedSecret,
        Buffer.from(`${networkScopeSalt}:${params.grantId}`, 'utf8'),
        Buffer.from(info, 'utf8'),
        32,
      ),
    );
  };

  const buildEnvelopeAad = (params: {
    readonly grantId: string;
    readonly issuerDeviceId: string;
    readonly targetDeviceId: string;
    readonly targetKeyFingerprint: string;
    readonly ephemeralPublicKey: string;
    readonly secretRef: string;
    readonly purpose: string;
    readonly credentialVersion: number;
    readonly bindingHash: string;
    readonly expiresAt?: number;
  }): string =>
    [
      '2',
      params.grantId,
      params.issuerDeviceId,
      params.targetDeviceId,
      params.targetKeyFingerprint,
      params.ephemeralPublicKey,
      params.secretRef,
      params.purpose,
      String(params.credentialVersion),
      params.bindingHash,
      params.expiresAt !== undefined ? String(params.expiresAt) : '',
    ].join('\0');

  const revocationKey = (issuerDeviceId: string, grantId: string) => `${issuerDeviceId}:${grantId}`;

  const isGrantRevoked = (issuerDeviceId: string, grantId: string): boolean =>
    Object.prototype.hasOwnProperty.call(vault.revokedGrantIds, revocationKey(issuerDeviceId, grantId));

  const toMetadata = (entry: StoredSecretEntry): SecretMetadata => {
    const grantMap = vault.grants[entry.secretRef] ?? {};
    const currentTime = now();
    const authorizedDevices = Object.values(grantMap)
      .filter((g) => !g.revoked && (!g.expiresAt || g.expiresAt > currentTime))
      .map((g) => g.deviceId)
      .sort();
    return {
      secretRef: entry.secretRef,
      purpose: entry.purpose,
      credentialVersion: entry.credentialVersion,
      hasLocalValue: options.role !== 'mobile' && Boolean(entry.ciphertext),
      source: entry.source ?? 'local',
      ...(entry.issuerDeviceId ? { issuerDeviceId: entry.issuerDeviceId } : {}),
      ...(entry.grantId ? { grantId: entry.grantId } : {}),
      authorizedDevices,
      ...(entry.bindingHash ? { bindingHash: entry.bindingHash } : {}),
      updatedAt: entry.updatedAt,
    };
  };

  return {
    get deviceIdentity(): {
      readonly deviceId: string;
      readonly role: DeviceRole;
      readonly alg: 'x25519-spki' | null;
      readonly publicKeySpki: string | null;
      readonly fingerprint: string | null;
    } {
      const kp = initialDeviceKey ?? ensureDeviceKeyPair();
      return {
        deviceId: options.deviceId,
        role: options.role,
        alg: kp ? 'x25519-spki' : null,
        publicKeySpki: kp?.publicKeySpki ?? null,
        fingerprint: kp?.fingerprint ?? null,
      };
    },

    recordVerifiedPeerKey(deviceId: string, publicKeySpki: string, expectedFingerprint?: string): VerifiedDeviceKey {
      const parsed = parseX25519PublicKey(publicKeySpki, expectedFingerprint);
      const prev = vault.knownPeerKeys[deviceId];
      if (!prev || prev.publicKeySpki !== parsed.publicKeySpki || prev.fingerprint !== parsed.fingerprint) {
        vault.knownPeerKeys[deviceId] = {
          publicKeySpki: parsed.publicKeySpki,
          fingerprint: parsed.fingerprint,
          seenAt: now(),
        };
        persist();
      }
      return { publicKeySpki: parsed.publicKeySpki, fingerprint: parsed.fingerprint };
    },

    getVerifiedPeerKey(deviceId: string): VerifiedDeviceKey | null {
      const stored = vault.knownPeerKeys[deviceId];
      if (!stored) return null;
      return { publicKeySpki: stored.publicKeySpki, fingerprint: stored.fingerprint };
    },

    put(input: {
      readonly secretRef: string;
      readonly value: string;
      readonly purpose?: string;
      readonly bindingHash?: string;
      readonly allowedDevices?: readonly string[];
    }): SecretMetadata {
      if (options.role === 'mobile') {
        throw new Error('Mobile device cannot store raw secret values locally');
      }
      const refErr = validateSecretRef(input.secretRef, 'secretRef');
      if (refErr) throw new Error(refErr.message);
      if (typeof input.value !== 'string' || !input.value) {
        throw new Error('Secret value must be a non-empty string');
      }
      const purpose = input.purpose?.trim() || (input.secretRef.split('/')[0] || 'provider');
      const existing = vault.entries[input.secretRef];
      const credentialVersion = (existing?.credentialVersion ?? 0) + 1;
      const bindingHash = input.bindingHash ?? existing?.bindingHash ?? '';
      const aad = `${input.secretRef}\0${purpose}\0${credentialVersion}`;
      const encrypted = encryptAesGcm(localKey(purpose), input.value, aad);
      const entry: StoredSecretEntry = {
        secretRef: input.secretRef,
        purpose,
        credentialVersion,
        ...encrypted,
        ...(bindingHash ? { bindingHash } : {}),
        source: 'local',
        updatedAt: now(),
      };
      vault.entries[input.secretRef] = entry;
      if (input.allowedDevices && input.allowedDevices.length > 0) {
        const grants = (vault.grants[input.secretRef] ??= {});
        for (const deviceId of input.allowedDevices) {
          const peerKey = vault.knownPeerKeys[deviceId];
          grants[deviceId] = {
            grantId: randomUUID(),
            secretRef: input.secretRef,
            deviceId,
            credentialVersion,
            bindingHash,
            approvedAt: now(),
            revoked: false,
            delivered: false,
            deliveryState: 'pending_peer',
            ...(peerKey ? { targetPublicKey: peerKey.publicKeySpki, targetKeyFingerprint: peerKey.fingerprint } : {}),
          };
        }
      }
      persist();
      return toMetadata(entry);
    },

    delete(secretRef: string): { readonly deleted: boolean; readonly revokedGrants: readonly SecretGrantRecord[] } {
      const existed = Boolean(vault.entries[secretRef] || vault.grants[secretRef]);
      if (!existed) return { deleted: false, revokedGrants: [] };
      const revokedGrants: SecretGrantRecord[] = [];
      const grantMap = vault.grants[secretRef];
      if (grantMap) {
        const ts = now();
        for (const grant of Object.values(grantMap)) {
          if (!grant.revoked) {
            revokedGrants.push(toPublicGrantRecord({ ...grant, revoked: true, revokedAt: ts }));
          }
        }
      }
      delete vault.entries[secretRef];
      delete vault.grants[secretRef];
      persist();
      return { deleted: true, revokedGrants };
    },

    list(): readonly SecretMetadata[] {
      return Object.values(vault.entries)
        .map(toMetadata)
        .sort((a, b) => a.secretRef.localeCompare(b.secretRef));
    },

    listGrants(secretRef?: string): readonly SecretGrantRecord[] {
      const out: SecretGrantRecord[] = [];
      if (secretRef !== undefined) {
        const grantMap = vault.grants[secretRef] ?? {};
        for (const g of Object.values(grantMap)) out.push(toPublicGrantRecord(g));
      } else {
        for (const grantMap of Object.values(vault.grants)) {
          for (const g of Object.values(grantMap)) out.push(toPublicGrantRecord(g));
        }
      }
      return out.sort((a, b) => a.secretRef.localeCompare(b.secretRef) || a.deviceId.localeCompare(b.deviceId));
    },

    getVersion(secretRef: string): number {
      return vault.entries[secretRef]?.credentialVersion ?? 0;
    },

    getRawLocal(secretRef: string): {
      readonly value: string;
      readonly credentialVersion: number;
      readonly purpose: string;
      readonly source: 'local' | 'grant';
      readonly issuerDeviceId?: string;
      readonly grantId?: string;
      readonly bindingHash?: string;
    } | null {
      if (options.role === 'mobile') return null;
      const entry = vault.entries[secretRef];
      if (!entry) return null;
      if (entry.expiresAt !== undefined && entry.expiresAt <= now()) {
        delete vault.entries[secretRef];
        persist();
        return null;
      }
      if (entry.source === 'grant' && entry.issuerDeviceId && entry.grantId && isGrantRevoked(entry.issuerDeviceId, entry.grantId)) {
        delete vault.entries[secretRef];
        persist();
        return null;
      }
      const aad = `${entry.secretRef}\0${entry.purpose}\0${entry.credentialVersion}`;
      try {
        const value = decryptAesGcm(localKey(entry.purpose), entry, aad);
        return {
          value,
          credentialVersion: entry.credentialVersion,
          purpose: entry.purpose,
          source: entry.source ?? 'local',
          ...(entry.issuerDeviceId ? { issuerDeviceId: entry.issuerDeviceId } : {}),
          ...(entry.grantId ? { grantId: entry.grantId } : {}),
          ...(entry.bindingHash ? { bindingHash: entry.bindingHash } : {}),
        };
      } catch {
        return null;
      }
    },

    approveDevice(
      input: SecretDeviceGrantInput & {
        readonly bindingHash: string;
        readonly verifiedTargetKey?: VerifiedDeviceKey | null;
      },
    ): SecretGrantRecord {
      if (options.role === 'mobile') {
        throw new Error('Mobile device cannot approve raw secret grants');
      }
      const entry = vault.entries[input.secretRef];
      if (!entry) throw new Error(`Secret not found: ${input.secretRef}`);
      if (entry.source === 'grant') {
        throw new Error('Cannot re-grant a secret received via remote grant');
      }
      if (!input.deviceId || typeof input.deviceId !== 'string') throw new Error('deviceId is required');
      const targetKey = input.verifiedTargetKey ?? vault.knownPeerKeys[input.deviceId] ?? null;
      const grants = (vault.grants[input.secretRef] ??= {});
      const record: StoredGrantRecord = {
        grantId: randomUUID(),
        secretRef: input.secretRef,
        deviceId: input.deviceId,
        credentialVersion: entry.credentialVersion,
        bindingHash: input.bindingHash,
        approvedAt: now(),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        revoked: false,
        delivered: false,
        deliveryState: 'pending_peer',
        ...(targetKey
          ? { targetPublicKey: targetKey.publicKeySpki, targetKeyFingerprint: targetKey.fingerprint }
          : {}),
      };
      grants[input.deviceId] = record;
      vault.entries[input.secretRef] = { ...entry, bindingHash: input.bindingHash };
      persist();
      return toPublicGrantRecord(record);
    },

    markGrantDelivery(
      secretRef: string,
      deviceId: string,
      grantId: string,
      deliveryState: 'delivered' | 'pending_peer' | 'delivery_failed',
    ): SecretGrantRecord | null {
      const grant = vault.grants[secretRef]?.[deviceId];
      if (!grant || grant.grantId !== grantId) return null;
      const updated: StoredGrantRecord = {
        ...grant,
        delivered: deliveryState === 'delivered',
        deliveryState,
      };
      vault.grants[secretRef]![deviceId] = updated;
      persist();
      return toPublicGrantRecord(updated);
    },

    revokeDevice(secretRef: string, deviceId: string): { readonly revoked: boolean; readonly grant?: SecretGrantRecord } {
      const grant = vault.grants[secretRef]?.[deviceId];
      if (!grant || grant.revoked) return { revoked: false };
      const updated: StoredGrantRecord = {
        ...grant,
        revoked: true,
        revokedAt: now(),
      };
      vault.grants[secretRef]![deviceId] = updated;
      persist();
      return { revoked: true, grant: toPublicGrantRecord(updated) };
    },

    applyRevocation(input: {
      readonly secretRef: string;
      readonly issuerDeviceId: string;
      readonly grantId?: string;
      readonly revokedAt?: number;
    }): boolean {
      const ts = input.revokedAt ?? now();
      let mutated = false;
      if (input.grantId) {
        const rKey = revocationKey(input.issuerDeviceId, input.grantId);
        if (!Object.prototype.hasOwnProperty.call(vault.revokedGrantIds, rKey)) {
          vault.revokedGrantIds[rKey] = ts;
          mutated = true;
        }
      }
      const entry = vault.entries[input.secretRef];
      let purged = false;
      if (
        entry &&
        entry.source === 'grant' &&
        entry.issuerDeviceId === input.issuerDeviceId &&
        (!input.grantId || entry.grantId === input.grantId)
      ) {
        if (entry.grantId) {
          vault.revokedGrantIds[revocationKey(input.issuerDeviceId, entry.grantId)] = ts;
        }
        delete vault.entries[input.secretRef];
        purged = true;
        mutated = true;
      }
      if (mutated) persist();
      return purged;
    },

    invalidateGrantsForBindingChange(secretRef: string, newBindingHash: string): readonly SecretGrantRecord[] {
      const grants = vault.grants[secretRef];
      const revokedList: SecretGrantRecord[] = [];
      let mutated = false;
      const ts = now();
      if (grants) {
        for (const [deviceId, grant] of Object.entries(grants)) {
          if (!grant.revoked && grant.bindingHash !== newBindingHash) {
            const nextGrant: StoredGrantRecord = { ...grant, revoked: true, revokedAt: ts };
            grants[deviceId] = nextGrant;
            revokedList.push(toPublicGrantRecord(nextGrant));
            mutated = true;
          }
        }
      }
      const entry = vault.entries[secretRef];
      if (entry && entry.bindingHash !== newBindingHash) {
        vault.entries[secretRef] = { ...entry, bindingHash: newBindingHash };
        mutated = true;
      }
      if (mutated) persist();
      return revokedList;
    },

    exportEncryptedGrant(
      secretRef: string,
      targetDeviceId: string,
      expectedBindingHash: string,
      verifiedTargetKey?: VerifiedDeviceKey | null,
    ): EncryptedSecretGrant | null {
      if (options.role === 'mobile') return null;
      const entry = vault.entries[secretRef];
      if (!entry || entry.source === 'grant') return null;
      const grant = vault.grants[secretRef]?.[targetDeviceId];
      if (!grant || grant.revoked) return null;
      if (grant.expiresAt !== undefined && grant.expiresAt <= now()) return null;
      if (expectedBindingHash && grant.bindingHash !== expectedBindingHash) return null;

      // Resolve authentic X25519 key: prefer Tandem-verified key, pin if unset, reject mismatch if already pinned.
      let targetKeySpki = grant.targetPublicKey;
      let targetKeyFingerprint = grant.targetKeyFingerprint;
      if (verifiedTargetKey) {
        if (targetKeyFingerprint && targetKeyFingerprint !== verifiedTargetKey.fingerprint) {
          return null;
        }
        if (!targetKeySpki || !targetKeyFingerprint) {
          targetKeySpki = verifiedTargetKey.publicKeySpki;
          targetKeyFingerprint = verifiedTargetKey.fingerprint;
          vault.grants[secretRef]![targetDeviceId] = {
            ...grant,
            targetPublicKey: targetKeySpki,
            targetKeyFingerprint,
          };
          persist();
        }
      } else if (!targetKeySpki) {
        const cached = vault.knownPeerKeys[targetDeviceId];
        if (cached && (!targetKeyFingerprint || cached.fingerprint === targetKeyFingerprint)) {
          targetKeySpki = cached.publicKeySpki;
          targetKeyFingerprint = cached.fingerprint;
        }
      }
      if (!targetKeySpki || !targetKeyFingerprint) {
        return null;
      }

      const raw = this.getRawLocal(secretRef);
      if (!raw) return null;

      let parsedTarget: ReturnType<typeof parseX25519PublicKey>;
      try {
        parsedTarget = parseX25519PublicKey(targetKeySpki, targetKeyFingerprint);
      } catch {
        return null;
      }

      const ephemeral = generateKeyPairSync('x25519');
      const ephPubDer = ephemeral.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
      const ephemeralPublicKey = ephPubDer.toString('base64');
      const sharedSecret = diffieHellman({
        privateKey: ephemeral.privateKey,
        publicKey: parsedTarget.keyObject,
      });

      const wrapKey = deriveEnvelopeWrapKey(sharedSecret, {
        grantId: grant.grantId,
        issuerDeviceId: options.deviceId,
        targetDeviceId,
        targetKeyFingerprint: parsedTarget.fingerprint,
        secretRef,
        purpose: entry.purpose,
        credentialVersion: entry.credentialVersion,
        bindingHash: grant.bindingHash,
      });
      const aad = buildEnvelopeAad({
        grantId: grant.grantId,
        issuerDeviceId: options.deviceId,
        targetDeviceId,
        targetKeyFingerprint: parsedTarget.fingerprint,
        ephemeralPublicKey,
        secretRef,
        purpose: entry.purpose,
        credentialVersion: entry.credentialVersion,
        bindingHash: grant.bindingHash,
        ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
      });
      const encrypted = encryptAesGcm(wrapKey, raw.value, aad);
      return {
        version: 2,
        grantId: grant.grantId,
        issuerDeviceId: options.deviceId,
        secretRef,
        purpose: entry.purpose,
        targetDeviceId,
        targetKeyFingerprint: parsedTarget.fingerprint,
        ephemeralPublicKey,
        credentialVersion: entry.credentialVersion,
        bindingHash: grant.bindingHash,
        issuedAt: now(),
        ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
        ...encrypted,
        wrapKeyDigest: sha256Hex(wrapKey).slice(0, 16),
      };
    },

    importEncryptedGrant(grant: EncryptedSecretGrant, expectedBindingHash?: string): SecretMetadata {
      if (options.role === 'mobile') {
        throw new Error('Mobile device cannot import raw secret grants');
      }
      if (!grant || grant.version !== 2) {
        throw new Error('Unsupported encrypted secret grant version');
      }
      if (!grant.grantId || !grant.issuerDeviceId) {
        throw new Error('Encrypted secret grant missing grantId or issuerDeviceId');
      }
      if (grant.targetDeviceId !== options.deviceId) {
        throw new Error('Encrypted secret grant is bound to a different device');
      }
      const selfKey = ensureDeviceKeyPair();
      if (!selfKey) {
        throw new Error('Local X25519 device keypair unavailable');
      }
      if (grant.targetKeyFingerprint !== selfKey.fingerprint) {
        throw new Error('Encrypted secret grant is bound to a different device key');
      }
      if (grant.expiresAt !== undefined && grant.expiresAt <= now()) {
        throw new Error('Encrypted secret grant has expired');
      }
      if (isGrantRevoked(grant.issuerDeviceId, grant.grantId)) {
        throw new Error('Encrypted secret grant has been revoked');
      }
      if (expectedBindingHash && grant.bindingHash !== expectedBindingHash) {
        throw new Error('Encrypted secret grant binding mismatch');
      }

      const parsedEph = parseX25519PublicKey(grant.ephemeralPublicKey);
      const sharedSecret = diffieHellman({
        privateKey: selfKey.privateKey,
        publicKey: parsedEph.keyObject,
      });
      const wrapKey = deriveEnvelopeWrapKey(sharedSecret, {
        grantId: grant.grantId,
        issuerDeviceId: grant.issuerDeviceId,
        targetDeviceId: options.deviceId,
        targetKeyFingerprint: selfKey.fingerprint,
        secretRef: grant.secretRef,
        purpose: grant.purpose,
        credentialVersion: grant.credentialVersion,
        bindingHash: grant.bindingHash,
      });
      if (sha256Hex(wrapKey).slice(0, 16) !== grant.wrapKeyDigest) {
        throw new Error('Encrypted secret grant wrap key verification failed');
      }
      const aad = buildEnvelopeAad({
        grantId: grant.grantId,
        issuerDeviceId: grant.issuerDeviceId,
        targetDeviceId: options.deviceId,
        targetKeyFingerprint: selfKey.fingerprint,
        ephemeralPublicKey: parsedEph.publicKeySpki,
        secretRef: grant.secretRef,
        purpose: grant.purpose,
        credentialVersion: grant.credentialVersion,
        bindingHash: grant.bindingHash,
        ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
      });
      const plaintext = decryptAesGcm(wrapKey, grant, aad);
      const localAad = `${grant.secretRef}\0${grant.purpose}\0${grant.credentialVersion}`;
      const encrypted = encryptAesGcm(localKey(grant.purpose), plaintext, localAad);
      const entry: StoredSecretEntry = {
        secretRef: grant.secretRef,
        purpose: grant.purpose,
        credentialVersion: grant.credentialVersion,
        ...encrypted,
        bindingHash: grant.bindingHash,
        source: 'grant',
        issuerDeviceId: grant.issuerDeviceId,
        grantId: grant.grantId,
        ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
        updatedAt: now(),
      };
      vault.entries[grant.secretRef] = entry;
      persist();
      return toMetadata(entry);
    },
  };
}
