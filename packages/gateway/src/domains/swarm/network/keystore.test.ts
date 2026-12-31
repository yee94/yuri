import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEncryptedFileKeyStore, ensurePersistentInstanceId } from './keystore.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-keystore-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('ensurePersistentInstanceId', () => {
  it('generates and persists a stable instanceId per dataDir without colliding across instances', async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();

    const firstA = await ensurePersistentInstanceId(dirA, 'yuri');
    const secondA = await ensurePersistentInstanceId(dirA, 'yuri');
    const firstB = await ensurePersistentInstanceId(dirB, 'yuri');

    expect(firstA).toMatch(/^inst_[a-zA-Z0-9_-]+$/);
    expect(secondA).toBe(firstA);
    expect(firstB).not.toBe(firstA);
  });
});

describe('EncryptedFileKeyStore', () => {
  it('encrypts secrets at rest with 0600 permissions and never writes plaintext credentials to disk', async () => {
    const dir = await makeTempDir();
    const instanceId = await ensurePersistentInstanceId(dir, 'yuri');
    const store = createEncryptedFileKeyStore({ dataDir: dir, appId: 'yuri', instanceId });

    const secretText = 'tandem_secret_ed25519_seed_9f8e7d6c5b4a3210_super_private';
    const tokenText = 'bearer_live_grant_token_xyz_do_not_expose';

    await store.set('device.privateKey', new TextEncoder().encode(secretText));
    await store.set('session.grant', new TextEncoder().encode(tokenText));

    const loadedKey = await store.get('device.privateKey');
    const loadedToken = await store.get('session.grant');
    expect(new TextDecoder().decode(loadedKey!)).toBe(secretText);
    expect(new TextDecoder().decode(loadedToken!)).toBe(tokenText);

    // Inspect persisted files on disk: zero plaintext secrets, strict 0600 permissions
    const sealedPath = path.join(dir, 'swarm', 'network', 'keystore.sealed.json');
    const rawDisk = await readFile(sealedPath, 'utf8');
    expect(rawDisk).not.toContain(secretText);
    expect(rawDisk).not.toContain(tokenText);
    expect(rawDisk).not.toContain('device.privateKey');
    expect(rawDisk).not.toContain('session.grant');

    const fileStat = await stat(sealedPath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    // Re-open from a fresh store instance (simulating Gateway restart)
    const reopened = createEncryptedFileKeyStore({ dataDir: dir, appId: 'yuri', instanceId });
    expect(new TextDecoder().decode((await reopened.get('device.privateKey'))!)).toBe(secretText);
  });

  it('rejects tampered ciphertext via AES-GCM authentication tag', async () => {
    const dir = await makeTempDir();
    const instanceId = await ensurePersistentInstanceId(dir, 'yuri');
    const store = createEncryptedFileKeyStore({ dataDir: dir, appId: 'yuri', instanceId });
    await store.set('device.seed', new TextEncoder().encode('authentic-seed-material'));

    const sealedPath = path.join(dir, 'swarm', 'network', 'keystore.sealed.json');
    const parsed = JSON.parse(await readFile(sealedPath, 'utf8')) as {
      entries: Record<string, { ciphertext: string; iv: string; tag: string; alg: string }>;
    };
    const [entryKey] = Object.keys(parsed.entries);
    const entry = parsed.entries[entryKey!]!;
    // Flip a byte in ciphertext
    const bytes = Buffer.from(entry.ciphertext, 'base64');
    bytes[0] = bytes[0]! ^ 0xff;
    entry.ciphertext = bytes.toString('base64');
    await writeFile(sealedPath, JSON.stringify(parsed), { mode: 0o600 });

    const reopened = createEncryptedFileKeyStore({ dataDir: dir, appId: 'yuri', instanceId });
    await expect(reopened.get('device.seed')).rejects.toThrow(/tamper|auth|decrypt|corrupt/i);
  });

  it('deletes individual keys and clears all sensitive material on clear()', async () => {
    const dir = await makeTempDir();
    const instanceId = await ensurePersistentInstanceId(dir, 'yuri');
    const store = createEncryptedFileKeyStore({ dataDir: dir, appId: 'yuri', instanceId });

    await store.set('k1', new Uint8Array([1, 2, 3]));
    await store.set('k2', new Uint8Array([4, 5, 6]));
    await store.delete('k1');
    expect(await store.get('k1')).toBeNull();
    expect(await store.get('k2')).toEqual(new Uint8Array([4, 5, 6]));

    await store.clear();
    const reopened = createEncryptedFileKeyStore({ dataDir: dir, appId: 'yuri', instanceId });
    expect(await reopened.get('k2')).toBeNull();
  });
});
