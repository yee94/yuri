import crypto from 'node:crypto';
import type { SettingsFile, Settings } from '../auth/settings-file.ts';

interface JwkPair {
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey;
}

const pair = (settings: Settings, key: string): JwkPair | null => {
  const value = settings[key] as Partial<JwkPair> | undefined;
  return value?.privateJwk && value.publicJwk ? (value as JwkPair) : null;
};

/** Fixed key order so the hash is stable. Must match the push relay's derivation. */
const canonicalPublicJwkString = (jwk: JsonWebKey): string =>
  JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });

const deriveServerId = (jwk: JsonWebKey): string =>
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
