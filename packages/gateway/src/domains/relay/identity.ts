/**
 * Persistent relay identity (same settings keys as the legacy server, so `serverId` and paired
 * devices survive the migration) and the per-machine host claim.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { guard } from 'radashi';
import path from 'node:path';
import { Effect } from 'effect';
import type { NativeEngineService } from '../../core/native-engine.ts';
import type { SettingsFile, Settings } from '../auth/settings-file.ts';

export interface RelayIdentity {
  readonly serverId: string;
  readonly hostEncPubJwk: JsonWebKey;
  readonly hostEncPrivateJwk: JsonWebKey;
  readonly signRelayAuth: (role: string, connectionId?: string | null) => { ts: number; sig: string; pk: string };
}

interface JwkPair {
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey;
}

const pair = (settings: Settings, key: string): JwkPair | null => {
  const value = settings[key] as Partial<JwkPair> | undefined;
  return value?.privateJwk && value.publicJwk ? (value as JwkPair) : null;
};

/** Fixed key order so the hash is stable. Must match the push relay's derivation. */
export const canonicalPublicJwkString = (jwk: JsonWebKey): string =>
  JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });

export const deriveServerId = (jwk: JsonWebKey): string =>
  crypto.createHash('sha256').update(canonicalPublicJwkString(jwk)).digest('base64url');

const generateSigningPair = (): JwkPair => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateJwk: privateKey.export({ format: 'jwk' }), publicJwk: publicKey.export({ format: 'jwk' }) };
};

export interface PushRelaySigner {
  readonly serverId: string;
  /** Exactly `{ crv, kty, x, y }`; the push relay rejects any other JWK shape. */
  readonly publicKeyJwk: { crv: string; kty: string; x: string; y: string };
  readonly sign: (message: string) => string;
}

/**
 * Signs push relay requests with the relay signing key, so APNs tokens are owned by the same
 * `serverId` the Private Relay knows. Creates the key when this host has never paired.
 */
export function createPushRelaySignerLoader(settings: SettingsFile) {
  let cached: Promise<PushRelaySigner> | null = null;
  const load = async (): Promise<PushRelaySigner> => {
    const stored = await settings.update((current) =>
      pair(current, 'relaySigningKey') ? current : { ...current, relaySigningKey: generateSigningPair() },
    );
    const signing = pair(stored, 'relaySigningKey')!;
    const privateKey = crypto.createPrivateKey({ key: signing.privateJwk as crypto.JsonWebKey, format: 'jwk' });
    const { crv, kty, x, y } = signing.publicJwk;
    return {
      serverId: deriveServerId(signing.publicJwk),
      publicKeyJwk: { crv: String(crv), kty: String(kty), x: String(x), y: String(y) },
      sign: (message) =>
        crypto.sign('SHA256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
    };
  };
  return () => {
    cached ??= load().catch((error) => {
      cached = null;
      throw error;
    });
    return cached;
  };
}

export function createRelayIdentityLoader(settings: SettingsFile, engine: NativeEngineService) {
  let cached: Promise<RelayIdentity> | null = null;

  const load = async (): Promise<RelayIdentity> => {
    // `update` reads strictly: a corrupt file throws instead of minting a new trust anchor.
    const encryption = pair(await settings.read(), 'relayEncryptionKey') ?? (await Effect.runPromise(engine.generateRelayKeyPair()));
    const stored = await settings.update((current) => {
      const next = { ...current };
      if (!pair(next, 'relaySigningKey')) next.relaySigningKey = generateSigningPair();
      if (!pair(next, 'relayEncryptionKey')) {
        next.relayEncryptionKey = { privateJwk: encryption.privateJwk, publicJwk: encryption.publicJwk };
      }
      return next;
    });
    const signing = pair(stored, 'relaySigningKey')!;
    const enc = pair(stored, 'relayEncryptionKey')!;
    const privateKey = crypto.createPrivateKey({ key: signing.privateJwk as crypto.JsonWebKey, format: 'jwk' });
    const serverId = deriveServerId(signing.publicJwk);
    const pk = Buffer.from(canonicalPublicJwkString(signing.publicJwk), 'utf8').toString('base64url');
    return {
      serverId,
      hostEncPubJwk: enc.publicJwk,
      hostEncPrivateJwk: enc.privateJwk,
      signRelayAuth(role, connectionId) {
        const ts = Date.now();
        const message = Buffer.from(`${ts}.${serverId}.${role}.${connectionId ?? ''}`);
        const sig = crypto.sign('SHA256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
        return { ts, sig, pk };
      },
    };
  };

  return () => {
    cached ??= load().catch((error) => {
      cached = null;
      throw error;
    });
    return cached;
  };
}

/**
 * Cooperative claim: every local instance shares one `serverId`, and two hosts would evict each other
 * at the relay forever. A dead holder's claim is stale; explicit pairing intent overrides.
 */
export function createRelayHostLock(lockFilePath: string) {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
  const claim = (): number | null =>
    guard(() => {
      const pid = Number((JSON.parse(fs.readFileSync(lockFilePath, 'utf8')) as { pid?: unknown }).pid);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    }) ?? null;
  const liveClaimantPid = () => {
    const pid = claim();
    return pid !== null && alive(pid) ? pid : null;
  };
  const forceClaim = () => {
    try {
      fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
      fs.writeFileSync(lockFilePath, JSON.stringify({ pid: process.pid, claimedAt: new Date().toISOString() }));
    } catch {
      // An unwritable data dir must not take the relay down; the relay still enforces a single host.
      console.warn('[relay] could not write host claim file');
    }
    return true;
  };
  return {
    liveClaimantPid,
    forceClaim,
    tryClaim() {
      const holder = liveClaimantPid();
      return holder !== null && holder !== process.pid ? false : forceClaim();
    },
    holdsClaim: () => liveClaimantPid() === process.pid,
    release() {
      if (claim() !== process.pid) return;
      try {
        fs.unlinkSync(lockFilePath);
      } catch {
        // already gone
      }
    },
  };
}
