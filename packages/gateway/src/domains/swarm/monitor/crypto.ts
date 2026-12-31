import crypto from 'node:crypto';
import type { Identity } from '../contracts.ts';

const BLOCK_MAGIC = Buffer.from('YFH1', 'ascii');
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const HEX_64 = /^[0-9a-f]{64}$/i;

export class HostedCryptoError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HostedCryptoError';
    this.status = status;
    this.code = code;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function isSmallDataHostableScope(scope: string): boolean {
  const lower = scope.toLowerCase();
  const excluded = [
    'transcript:',
    'transcript.',
    'content:',
    'content.',
    'attachment:',
    'attachment.',
    'blob:',
    'blob.',
    'body:',
    'body.',
    'media:',
    'media.',
  ];
  return !excluded.some((prefix) => lower.startsWith(prefix));
}

export function hasHostedKeyMaterial(input: {
  readonly encryptionKey?: Uint8Array | string;
  readonly recoveryKey?: string;
}): boolean {
  if (input.encryptionKey instanceof Uint8Array) {
    return input.encryptionKey.byteLength === KEY_LENGTH;
  }
  if (typeof input.encryptionKey === 'string') {
    return HEX_64.test(input.encryptionKey.trim());
  }
  if (typeof input.recoveryKey === 'string') {
    return input.recoveryKey.trim().length >= 16;
  }
  return false;
}

/**
 * Derives a space-bound 32-byte AES-256-GCM key using HKDF-SHA256.
 * Binding (issuerId, accountId, networkId, appId, space) guarantees ciphertexts
 * cannot be replayed across spaces, accounts, or applications.
 */
export function deriveSpaceHostedKey(params: {
  readonly encryptionKey?: Uint8Array | string;
  readonly recoveryKey?: string;
  readonly identity: Pick<Identity, 'issuerId' | 'accountId' | 'networkId' | 'appId'>;
  readonly space: string;
}): Uint8Array {
  let ikm: Buffer;
  if (params.encryptionKey instanceof Uint8Array) {
    if (params.encryptionKey.byteLength !== KEY_LENGTH) {
      throw new HostedCryptoError(400, 'hosted_key_invalid', 'Hosted encryptionKey must be exactly 32 bytes');
    }
    ikm = Buffer.from(params.encryptionKey);
  } else if (typeof params.encryptionKey === 'string') {
    const trimmed = params.encryptionKey.trim();
    if (!HEX_64.test(trimmed)) {
      throw new HostedCryptoError(400, 'hosted_key_invalid', 'Hosted encryptionKey hex string must be 64 hex chars');
    }
    ikm = Buffer.from(trimmed, 'hex');
  } else if (typeof params.recoveryKey === 'string' && params.recoveryKey.trim().length >= 16) {
    ikm = Buffer.from(params.recoveryKey.trim(), 'utf8');
  } else {
    throw new HostedCryptoError(
      400,
      'hosted_key_required',
      'Hosted Folio storage requires explicit encryptionKey or recoveryKey; plaintext upload is prohibited',
    );
  }

  try {
    const salt = Buffer.from(
      `yuri.folio.hosted.v1|${params.identity.issuerId}|${params.identity.accountId}|${params.identity.networkId}|${params.identity.appId}`,
      'utf8',
    );
    const info = Buffer.from(`space:${params.space}`, 'utf8');
    const derived = crypto.hkdfSync('sha256', ikm, salt, info, KEY_LENGTH);
    return new Uint8Array(derived);
  } finally {
    ikm.fill(0);
  }
}

export function buildHostedAad(params: {
  readonly identity: Pick<Identity, 'issuerId' | 'accountId' | 'networkId' | 'appId'>;
  readonly space: string;
  readonly scope: string;
  readonly purpose: 'part' | 'manifest' | 'cut';
}): Uint8Array {
  return Buffer.from(
    [
      'yfh1',
      params.identity.issuerId,
      params.identity.accountId,
      params.identity.networkId,
      params.identity.appId,
      params.space,
      params.scope,
      params.purpose,
    ].join('\u001f'),
    'utf8',
  );
}

export function encryptHostedBlock(
  key: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): { readonly blockId: string; readonly wireBytes: Uint8Array } {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wire = Buffer.concat([BLOCK_MAGIC, iv, tag, encrypted]);
  const wireBytes = new Uint8Array(wire.buffer, wire.byteOffset, wire.byteLength);
  return {
    blockId: sha256Hex(wireBytes),
    wireBytes,
  };
}

export function decryptHostedBlock(
  key: Uint8Array,
  expectedBlockId: string,
  wireBytes: Uint8Array,
  aad: Uint8Array,
): Uint8Array {
  const actualHash = sha256Hex(wireBytes);
  if (actualHash !== expectedBlockId.toLowerCase()) {
    throw new HostedCryptoError(422, 'corrupt_block', 'Hosted block digest mismatch');
  }
  const minLen = BLOCK_MAGIC.byteLength + IV_LENGTH + TAG_LENGTH;
  if (wireBytes.byteLength < minLen) {
    throw new HostedCryptoError(422, 'corrupt_block', 'Hosted block truncated');
  }
  for (let i = 0; i < BLOCK_MAGIC.byteLength; i += 1) {
    if (wireBytes[i] !== BLOCK_MAGIC[i]) {
      throw new HostedCryptoError(422, 'corrupt_block', 'Hosted block header mismatch');
    }
  }

  const ivOffset = BLOCK_MAGIC.byteLength;
  const tagOffset = ivOffset + IV_LENGTH;
  const dataOffset = tagOffset + TAG_LENGTH;

  const iv = wireBytes.subarray(ivOffset, tagOffset);
  const tag = wireBytes.subarray(tagOffset, dataOffset);
  const ciphertext = wireBytes.subarray(dataOffset);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength);
  } catch {
    throw new HostedCryptoError(422, 'corrupt_block', 'Hosted block authentication failed');
  }
}

export function encryptOpaqueCut(
  key: Uint8Array,
  payload: Record<string, unknown>,
  aad: Uint8Array,
): string {
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const { wireBytes } = encryptHostedBlock(key, plaintext, aad);
  return Buffer.from(wireBytes).toString('base64');
}

export function decryptOpaqueCut(
  key: Uint8Array,
  opaqueCut: unknown,
  aad: Uint8Array,
): Record<string, unknown> {
  if (typeof opaqueCut !== 'string' || opaqueCut.length === 0) {
    throw new HostedCryptoError(422, 'corrupt_checkpoint', 'Checkpoint cut must be an opaque ciphertext string');
  }
  const wire = Buffer.from(opaqueCut, 'base64');
  const wireBytes = new Uint8Array(wire.buffer, wire.byteOffset, wire.byteLength);
  const blockId = sha256Hex(wireBytes);
  const plain = decryptHostedBlock(key, blockId, wireBytes, aad);
  try {
    const parsed: unknown = JSON.parse(Buffer.from(plain).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HostedCryptoError(422, 'corrupt_checkpoint', 'Decrypted checkpoint cut is not an object');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HostedCryptoError) throw err;
    throw new HostedCryptoError(422, 'corrupt_checkpoint', 'Decrypted checkpoint cut is malformed JSON');
  }
}

export function zeroizeKey(key: Uint8Array | null | undefined): void {
  if (key) {
    key.fill(0);
  }
}
