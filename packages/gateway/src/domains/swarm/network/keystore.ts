import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SwarmNetworkError } from './errors.ts';
import type { TandemKeyStore } from './sdk-types.ts';

interface SealedEntry {
  readonly alg: 'aes-256-gcm';
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

interface SealedStoreDocument {
  readonly version: 1;
  readonly instanceId: string;
  readonly entries: Record<string, SealedEntry>;
}

interface PersistedInstanceMeta {
  readonly version: 1;
  readonly appId: string;
  readonly instanceId: string;
  readonly createdAt: number;
}

const INSTANCE_ID_PATTERN = /^inst_[a-zA-Z0-9_-]{8,128}$/;

const fileQueues = new Map<string, Promise<void>>();

function enqueuePath<T>(filePath: string, work: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(filePath) ?? Promise.resolve();
  const next = previous.then(work, work);
  const release = () => {
    if (fileQueues.get(filePath) === tail) fileQueues.delete(filePath);
  };
  const tail = next.then(release, release);
  fileQueues.set(filePath, tail);
  return next;
}

async function writeAtomicPrivate(filePath: string, content: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, content, { mode: 0o600 });
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, filePath);
}

/**
 * Generates and persists a stable per-dataDir instanceId so restarts keep identity
 * while multiple local instances with distinct dataDirs never collide.
 */
export async function ensurePersistentInstanceId(
  dataDir: string,
  appId: string,
  explicitInstanceId?: string,
): Promise<string> {
  if (explicitInstanceId) {
    return explicitInstanceId;
  }
  const metaPath = path.join(dataDir, 'swarm', 'network', 'instance.json');
  return enqueuePath(metaPath, async () => {
    try {
      const raw = await fs.readFile(metaPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedInstanceMeta>;
      if (parsed.version !== 1 || parsed.appId !== appId || typeof parsed.instanceId !== 'string' || !INSTANCE_ID_PATTERN.test(parsed.instanceId)) {
        throw new Error('Unrecognized instance metadata');
      }
      return parsed.instanceId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new SwarmNetworkError({
          code: 'keystore_corrupt',
          message: 'Failed to read persisted swarm instance metadata',
          cause: error,
        });
      }
    }

    const existingStore = await fs.stat(path.join(path.dirname(metaPath), 'keystore.sealed.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existingStore) throw new SwarmNetworkError({ code: 'keystore_corrupt', message: 'Missing identity for existing credentials' });
    const generated = `inst_${crypto.randomUUID().replace(/-/g, '')}`;
    const doc: PersistedInstanceMeta = {
      version: 1,
      appId,
      instanceId: generated,
      createdAt: Date.now(),
    };
    await writeAtomicPrivate(metaPath, JSON.stringify(doc, null, 2));
    return generated;
  });
}

export interface EncryptedFileKeyStoreOptions {
  readonly dataDir: string;
  readonly appId: string;
  readonly instanceId: string;
  /** Optional 32-byte master wrapping key; defaults to a 0600 host-local key file in dataDir. */
  readonly masterKey?: Uint8Array;
}

export interface EncryptedFileKeyStore extends TandemKeyStore {
  get(key: string): Promise<Uint8Array | null>;
  set(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export function createEncryptedFileKeyStore(options: EncryptedFileKeyStoreOptions): EncryptedFileKeyStore {
  const baseDir = path.join(options.dataDir, 'swarm', 'network');
  const sealedPath = path.join(baseDir, 'keystore.sealed.json');
  const masterKeyPath = path.join(baseDir, '.master.bin');

  let cachedMasterKey: Buffer | null = options.masterKey ? Buffer.from(options.masterKey) : null;

  async function resolveMasterKey(doc: SealedStoreDocument): Promise<Buffer> {
    if (cachedMasterKey) {
      if (cachedMasterKey.length !== 32) {
        throw new SwarmNetworkError({
          code: 'invalid_argument',
          message: 'KeyStore master key must be exactly 32 bytes',
        });
      }
      return cachedMasterKey;
    }

    try {
      const existing = await fs.readFile(masterKeyPath);
      if (existing.length === 32) {
        cachedMasterKey = existing;
        return existing;
      }
      throw new SwarmNetworkError({
        code: 'keystore_corrupt',
        message: 'Corrupt keystore master key length',
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    if (Object.keys(doc.entries).length) {
      throw new SwarmNetworkError({ code: 'keystore_corrupt', message: 'Missing key for existing credentials' });
    }
    const generated = crypto.randomBytes(32);
    await writeAtomicPrivate(masterKeyPath, generated);
    cachedMasterKey = generated;
    return generated;
  }

  function deriveSubkey(master: Buffer, info: string): Buffer {
    const derived = crypto.hkdfSync(
      'sha256',
      master,
      Buffer.from(`${options.appId}:${options.instanceId}`, 'utf8'),
      Buffer.from(info, 'utf8'),
      32,
    );
    return Buffer.from(derived);
  }

  function sealEntryKey(master: Buffer, keyName: string): string {
    const keyHashKey = deriveSubkey(master, 'tandem.keystore/key-index/v1');
    try {
      return crypto.createHmac('sha256', keyHashKey).update(keyName, 'utf8').digest('base64url');
    } finally {
      keyHashKey.fill(0);
    }
  }

  function aadFor(keyName: string): Buffer {
    return Buffer.from(`tandem.keystore/v1|${options.appId}|${options.instanceId}|${keyName}`, 'utf8');
  }

  async function readDocument(): Promise<SealedStoreDocument> {
    try {
      const raw = await fs.readFile(sealedPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SealedStoreDocument>;
      if (parsed.version !== 1 || parsed.instanceId !== options.instanceId || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
        throw new SwarmNetworkError({
          code: 'keystore_corrupt',
          message: 'Invalid sealed keystore document schema',
        });
      }
      return {
        version: 1,
        instanceId: parsed.instanceId,
        entries: { ...(parsed.entries as Record<string, SealedEntry>) },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, instanceId: options.instanceId, entries: {} };
      }
      if (error instanceof SwarmNetworkError) throw error;
      throw new SwarmNetworkError({
        code: 'keystore_corrupt',
        message: 'Failed to parse sealed keystore file',
        cause: error,
      });
    }
  }

  async function writeDocument(doc: SealedStoreDocument): Promise<void> {
    await writeAtomicPrivate(sealedPath, JSON.stringify(doc));
  }

  return {
    async get(key: string): Promise<Uint8Array | null> {
      return enqueuePath(sealedPath, async () => {
        const doc = await readDocument();
        const master = await resolveMasterKey(doc);
        const sealedKey = sealEntryKey(master, key);
        const entry = doc.entries[sealedKey];
        if (!entry) return null;

        if (entry.alg !== 'aes-256-gcm') {
          throw new SwarmNetworkError({
            code: 'keystore_corrupt',
            message: 'Unsupported keystore cipher algorithm',
          });
        }

        const encKey = deriveSubkey(master, 'tandem.keystore/entry-enc/v1');
        try {
          const iv = Buffer.from(entry.iv, 'base64');
          const tag = Buffer.from(entry.tag, 'base64');
          const ciphertext = Buffer.from(entry.ciphertext, 'base64');
          const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
          decipher.setAAD(aadFor(key));
          decipher.setAuthTag(tag);
          const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
          return new Uint8Array(plaintext);
        } catch (error) {
          throw new SwarmNetworkError({
            code: 'keystore_corrupt',
            message: 'Failed to authenticate or decrypt keystore entry (possible tampering)',
            cause: error,
          });
        } finally {
          encKey.fill(0);
        }
      });
    },

    async set(key: string, value: Uint8Array): Promise<void> {
      return enqueuePath(sealedPath, async () => {
        const doc = await readDocument();
        const master = await resolveMasterKey(doc);
        const sealedKey = sealEntryKey(master, key);
        const encKey = deriveSubkey(master, 'tandem.keystore/entry-enc/v1');
        const iv = crypto.randomBytes(12);
        try {
          const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
          cipher.setAAD(aadFor(key));
          const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
          const tag = cipher.getAuthTag();
          doc.entries[sealedKey] = {
            alg: 'aes-256-gcm',
            iv: iv.toString('base64'),
            tag: tag.toString('base64'),
            ciphertext: encrypted.toString('base64'),
          };
          await writeDocument(doc);
        } finally {
          encKey.fill(0);
        }
      });
    },

    async delete(key: string): Promise<void> {
      return enqueuePath(sealedPath, async () => {
        const doc = await readDocument();
        const master = await resolveMasterKey(doc);
        const sealedKey = sealEntryKey(master, key);
        if (!(sealedKey in doc.entries)) return;
        delete doc.entries[sealedKey];
        await writeDocument(doc);
      });
    },

    async clear(): Promise<void> {
      return enqueuePath(sealedPath, async () => {
        await readDocument();
        const empty: SealedStoreDocument = {
          version: 1,
          instanceId: options.instanceId,
          entries: {},
        };
        await writeDocument(empty);
      });
    },
  };
}
