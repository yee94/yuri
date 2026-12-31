import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from '../contracts.ts';
import { createNetworkService } from '../network/index.ts';
import { createConfig } from './index.ts';
import { createTestReplica } from './test-helpers.ts';
import type { EncryptedSecretGrant, SecretGrantRecord, SecretGrantSyncResult } from './types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../../../..');
const siblingTandemRoot = path.resolve(repoRoot, '..', 'tandem');
const defaultNativeLibName =
  process.platform === 'darwin'
    ? 'libtandem_sdk.dylib'
    : process.platform === 'win32'
      ? 'tandem_sdk.dll'
      : 'libtandem_sdk.so';

const REAL_SDK_PATH =
  process.env.YURI_TANDEM_SDK_PATH ?? path.join(siblingTandemRoot, 'sdk', 'network.ts');
const REAL_NATIVE_LIB =
  process.env.YURI_TANDEM_NATIVE_LIB ??
  process.env.TANDEM_SDK_LIB_PATH ??
  path.join(siblingTandemRoot, 'build', defaultNativeLibName);
const HAS_REAL_SDK = Boolean(fs.existsSync(REAL_SDK_PATH) && fs.existsSync(REAL_NATIVE_LIB));

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(!HAS_REAL_SDK)(
  'Real Tandem Native SDK dual-node secret grant closed loop (X25519 binding, delivery, isolation & revocation)',
  () => {
    it('binds grants to real Tandem-verified X25519 device keys, delivers over real Tandem transport, blocks unapproved device C, and purges on revoke', async () => {
      const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH).href)) as {
        TandemDirectoryServer: {
          start(opts: { allowSelfRegistration?: boolean; host: string; port: number }): Promise<{
            directoryUrl: string;
            relayUrl: string;
            issuerId: string;
            close(): Promise<void>;
          }>;
        };
      };

      const server = await sdkMod.TandemDirectoryServer.start({ allowSelfRegistration: true, host: '127.0.0.1', port: 0 });
      const dirA = await makeTempDir('yuri-real-grant-a-');
      const dirB = await makeTempDir('yuri-real-grant-b-');
      const dirC = await makeTempDir('yuri-real-grant-c-');

      const makeSvc = (dataDir: string, deviceName: string) =>
        createNetworkService({
          dataDir,
          appId: 'yuri',
          deviceName,
          sdkModulePath: REAL_SDK_PATH,
          nativeLibraryPath: REAL_NATIVE_LIB,
          profile: {
            directoryUrl: server.directoryUrl,
            relayUrl: server.relayUrl,
            issuerId: server.issuerId,
            enableDirectListen: true,
          },
          policy: { preloadServices: [] },
        });

      const svcA = makeSvc(dirA, 'Grant-Node-A');
      const svcB = makeSvc(dirB, 'Grant-Node-B');
      const svcC = makeSvc(dirC, 'Grant-Node-C');

      let cfgA: ReturnType<typeof createConfig> | null = null;
      let cfgB: ReturnType<typeof createConfig> | null = null;
      let cfgC: ReturnType<typeof createConfig> | null = null;

      try {
        const regA = await svcA.account.register({ requestId: 'grant-reg-a', accountId: 'grant-e2e-acct' });
        expect(regA.state).toBe('active');

        const joinNode = async (target: typeof svcB, reqId: string) => {
          const si = await target.account.signIn({
            requestId: reqId,
            accountId: 'grant-e2e-acct',
            networkId: regA.networkId,
          });
          expect(si.state).toBe('pending');
          const st = await svcA.status();
          await svcA.account.approve({
            requestId: `app-${reqId}`,
            joinRequestId: reqId,
            expectedEpoch: st.membershipEpoch!,
          });
          const claimed = await target.account.claimDecision({ joinRequestId: reqId });
          expect(claimed.state).toBe('active');
        };

        await joinNode(svcB, 'grant-join-b');
        await joinNode(svcC, 'grant-join-c');

        const netA = svcA.requireNetwork();
        const netB = svcB.requireNetwork();
        const netC = svcC.requireNetwork();

        // Shared logical config state (Folio replica), completely independent local secret vaults & master keys!
        const replica = createTestReplica();
        const ctxA: Context = { network: netA, replica, dataDir: dirA };
        const ctxB: Context = { network: netB, replica, dataDir: dirB };
        const ctxC: Context = { network: netC, replica, dataDir: dirC };

        cfgA = createConfig(ctxA, { watchFile: false });
        cfgB = createConfig(ctxB, { watchFile: false });
        cfgC = createConfig(ctxC, { watchFile: false });

        // Ensure all three real Tandem nodes have published their config-secret-grant offers with X25519 keys.
        await Promise.all([netA.flushPublications(), netB.flushPublications(), netC.flushPublications()]);

        const idA = cfgA.getDeviceGrantIdentity();
        const idB = cfgB.getDeviceGrantIdentity();
        const idC = cfgC.getDeviceGrantIdentity();
        expect(idA.alg).toBe('x25519-spki');
        expect(idB.alg).toBe('x25519-spki');
        expect(idC.alg).toBe('x25519-spki');
        expect(new Set([idA.fingerprint, idB.fingerprint, idC.fingerprint]).size).toBe(3);

        // Node A creates provider & stores secret locally (never replicated in plaintext).
        const rawSecret = 'sk-real-tandem-dual-node-9981';
        await cfgA.patch({
          scope: 'shared',
          operationId: 'real-grant-provider-1',
          changes: {
            providers: {
              work: {
                baseURL: 'http://127.0.0.1:3425/v1',
                apiKey: { secretRef: 'provider/work' },
                serviceIdentity: 'magpie-real',
              },
            },
          },
        });
        await cfgA.putSecret({
          secretRef: 'provider/work',
          value: rawSecret,
          providerId: 'work',
        });

        expect((await cfgA.resolveProviderSecret('work'))?.value).toBe(rawSecret);
        expect(await cfgB.resolveProviderSecret('work')).toBeNull();
        expect(await cfgC.resolveProviderSecret('work')).toBeNull();

        // Unapproved B syncing over real Tandem is denied by A.
        const preSyncB = await cfgB.syncSecretGrant('provider/work');
        expect(preSyncB.synced).toEqual([]);
        expect(preSyncB.denied).toEqual(['provider/work']);

        // UI attempting to self-report another device's public key is strictly rejected.
        const callerA = { principal: netA.self, signal: new AbortController().signal };
        const spoofRes = await cfgA.handle(
          new Request('http://local/api/yuri/swarm/config/secrets/grants', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              secretRef: 'provider/work',
              deviceId: netB.self.deviceId,
              devicePublicKey: 'forged-ui-key',
            }),
          }),
          callerA,
        );
        expect(spoofRes.status).toBe(400);
        expect(((await spoofRes.json()) as { code?: string }).code).toBe('DEVICE_KEY_SELF_REPORT_FORBIDDEN');

        // User approves Node B via HTTP API -> A discovers B's real Tandem offer key, wraps via X25519, pushes over real Tandem!
        const approveRes = await cfgA.handle(
          new Request('http://local/api/yuri/swarm/config/secrets/grants', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              secretRef: 'provider/work',
              deviceId: netB.self.deviceId,
            }),
          }),
          callerA,
        );
        expect(approveRes.status).toBe(200);
        const { grant } = (await approveRes.json()) as { grant: SecretGrantRecord };
        expect(grant.revoked).toBe(false);
        expect(grant.delivered).toBe(true);
        expect(grant.deliveryState).toBe('delivered');
        expect(grant.targetKeyFingerprint).toBe(idB.fingerprint);

        // Node B immediately resolves the exact same Provider secret!
        const resolvedB = await cfgB.resolveProviderSecret('work');
        expect(resolvedB?.value).toBe(rawSecret);
        expect(resolvedB?.credentialVersion).toBe(1);

        // GET /api/yuri/swarm/config/secrets/grants exposes grant metadata without secret value.
        const listGrantsRes = await cfgA.handle(
          new Request('http://local/api/yuri/swarm/config/secrets/grants?secretRef=provider%2Fwork'),
          callerA,
        );
        expect(listGrantsRes.status).toBe(200);
        const grantsBody = (await listGrantsRes.json()) as { grants: SecretGrantRecord[] };
        expect(grantsBody.grants).toHaveLength(1);
        expect(grantsBody.grants[0]).toMatchObject({
          deviceId: netB.self.deviceId,
          delivered: true,
          targetKeyFingerprint: idB.fingerprint,
          revoked: false,
        });

        // Zero plaintext leakage on disk on both Node A and Node B!
        expect(await readFile(cfgA.configPath, 'utf8')).not.toContain(rawSecret);
        expect(await readFile(cfgB.configPath, 'utf8')).not.toContain(rawSecret);
        const vaultDiskB = await readFile(path.join(path.dirname(cfgB.configPath), 'secrets', 'vault.json'), 'utf8');
        expect(vaultDiskB).not.toContain(rawSecret);

        // Unapproved Node C CANNOT fetch over real Tandem and CANNOT decrypt B's X25519 envelope!
        const syncC = await cfgC.syncSecretGrant('provider/work');
        expect(syncC.synced).toEqual([]);
        expect(syncC.denied).toEqual(['provider/work']);
        expect(await cfgC.resolveProviderSecret('work')).toBeNull();

        const capturedEnvelope = (await cfgA.exportEncryptedSecretGrant('provider/work', netB.self.deviceId)) as EncryptedSecretGrant;
        expect(capturedEnvelope).not.toBeNull();
        expect(capturedEnvelope.version).toBe(2);
        expect(JSON.stringify(capturedEnvelope)).not.toContain(rawSecret);
        await expect(cfgC.importEncryptedSecretGrant(capturedEnvelope)).rejects.toThrow();
        await expect(
          cfgC.importEncryptedSecretGrant({ ...capturedEnvelope, targetDeviceId: netC.self.deviceId }),
        ).rejects.toThrow();
        expect(await cfgC.resolveProviderSecret('work')).toBeNull();

        // Revoke Node B via HTTP API -> A pushes real Tandem /secret-grant/revoke & writes tombstone -> B immediately loses access!
        const revokeRes = await cfgA.handle(
          new Request('http://local/api/yuri/swarm/config/secrets/grants', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'revoke',
              secretRef: 'provider/work',
              deviceId: netB.self.deviceId,
            }),
          }),
          callerA,
        );
        expect(revokeRes.status).toBe(200);
        expect((await revokeRes.json()) as { revoked: boolean }).toEqual({ revoked: true });

        // Node B can NO LONGER resolve, replay captured envelope, or pull over real Tandem!
        expect(await cfgB.resolveProviderSecret('work')).toBeNull();
        await expect(cfgB.importEncryptedSecretGrant(capturedEnvelope)).rejects.toThrow();
        const callerB = { principal: netB.self, signal: new AbortController().signal };
        const postRevokeSyncRes = await cfgB.handle(
          new Request('http://local/api/yuri/swarm/config/secrets/sync', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ secretRef: 'provider/work' }),
          }),
          callerB,
        );
        expect(postRevokeSyncRes.status).toBe(200);
        const postRevokeSync = (await postRevokeSyncRes.json()) as SecretGrantSyncResult;
        expect(postRevokeSync.synced).toEqual([]);
        expect(postRevokeSync.denied).toEqual(['provider/work']);
        expect(await cfgB.resolveProviderSecret('work')).toBeNull();
      } finally {
        await Promise.allSettled([cfgA?.close(), cfgB?.close(), cfgC?.close()]);
        await Promise.allSettled([svcA.close(), svcB.close(), svcC.close()]);
        await server.close();
      }
    }, 30_000);

    it('supports offline approval -> restart with persisted X25519 key -> Tandem pull sync, and offline revocation purge on reconnect', async () => {
      const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH).href)) as {
        TandemDirectoryServer: {
          start(opts: { allowSelfRegistration?: boolean; host: string; port: number }): Promise<{
            directoryUrl: string;
            relayUrl: string;
            issuerId: string;
            close(): Promise<void>;
          }>;
        };
      };

      const server = await sdkMod.TandemDirectoryServer.start({ allowSelfRegistration: true, host: '127.0.0.1', port: 0 });
      const dirA = await makeTempDir('yuri-real-offline-a-');
      const dirB = await makeTempDir('yuri-real-offline-b-');

      const makeSvc = (dataDir: string, deviceName: string) =>
        createNetworkService({
          dataDir,
          appId: 'yuri',
          deviceName,
          sdkModulePath: REAL_SDK_PATH,
          nativeLibraryPath: REAL_NATIVE_LIB,
          profile: {
            directoryUrl: server.directoryUrl,
            relayUrl: server.relayUrl,
            issuerId: server.issuerId,
            enableDirectListen: true,
          },
          policy: { preloadServices: [] },
        });

      const svcA = makeSvc(dirA, 'Offline-Node-A');
      const svcB = makeSvc(dirB, 'Offline-Node-B');

      let cfgA: ReturnType<typeof createConfig> | null = null;
      let cfgB: ReturnType<typeof createConfig> | null = null;

      try {
        const regA = await svcA.account.register({ requestId: 'off-reg-a', accountId: 'off-e2e-acct' });
        const siB = await svcB.account.signIn({
          requestId: 'off-join-b',
          accountId: 'off-e2e-acct',
          networkId: regA.networkId,
        });
        expect(siB.state).toBe('pending');
        const st = await svcA.status();
        await svcA.account.approve({
          requestId: 'app-off-join-b',
          joinRequestId: 'off-join-b',
          expectedEpoch: st.membershipEpoch!,
        });
        const claimed = await svcB.account.claimDecision({ joinRequestId: 'off-join-b' });
        expect(claimed.state).toBe('active');

        const netA = svcA.requireNetwork();
        const netB = svcB.requireNetwork();
        const replica = createTestReplica();
        const ctxA: Context = { network: netA, replica, dataDir: dirA };
        const ctxB: Context = { network: netB, replica, dataDir: dirB };

        cfgA = createConfig(ctxA, { watchFile: false });
        cfgB = createConfig(ctxB, { watchFile: false });
        await Promise.all([netA.flushPublications(), netB.flushPublications()]);
        const originalFingerprintB = cfgB.getDeviceGrantIdentity().fingerprint;
        expect(originalFingerprintB).toMatch(/^[a-f0-9]{32}$/);

        // B goes offline before A approves.
        await cfgB.close();
        cfgB = null;
        await netB.flushPublications();

        const rawSecret = 'sk-real-offline-recovery-7712';
        await cfgA.patch({
          scope: 'shared',
          operationId: 'off-p-1',
          changes: {
            providers: {
              work: {
                baseURL: 'http://127.0.0.1:3425/v1',
                apiKey: { secretRef: 'provider/work' },
              },
            },
          },
        });
        await cfgA.putSecret({ secretRef: 'provider/work', value: rawSecret, providerId: 'work' });

        // Approve while B is offline -> recorded as pending_peer (never loses approval, never trusts UI key).
        const pendingGrant = await cfgA.approveSecretDevice({
          secretRef: 'provider/work',
          deviceId: netB.self.deviceId,
        });
        expect(pendingGrant.delivered).toBe(false);
        expect(pendingGrant.deliveryState).toBe('pending_peer');

        // B comes back online with the exact same persisted X25519 keypair.
        cfgB = createConfig(ctxB, { watchFile: false });
        await netB.flushPublications();
        expect(cfgB.getDeviceGrantIdentity().fingerprint).toBe(originalFingerprintB);

        // B pulls over real Tandem via HTTP /api/yuri/swarm/config/secrets/sync!
        const callerB = { principal: netB.self, signal: new AbortController().signal };
        const syncRes = await cfgB.handle(
          new Request('http://local/api/yuri/swarm/config/secrets/sync', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          }),
          callerB,
        );
        expect(syncRes.status).toBe(200);
        const syncResult = (await syncRes.json()) as SecretGrantSyncResult;
        expect(syncResult.ok).toBe(true);
        expect(syncResult.synced.map((s) => s.secretRef)).toEqual(['provider/work']);
        expect((await cfgB.resolveProviderSecret('work'))?.value).toBe(rawSecret);

        // Now B goes offline again while A revokes B!
        await cfgB.close();
        cfgB = null;
        await netB.flushPublications();

        expect(await cfgA.revokeSecretDevice('provider/work', netB.self.deviceId)).toBe(true);

        // When B restarts, durable revocation tombstone immediately purges the previously granted secret!
        cfgB = createConfig(ctxB, { watchFile: false });
        await netB.flushPublications();
        expect(await cfgB.resolveProviderSecret('work')).toBeNull();
        const afterRevokeSync = await cfgB.syncSecretGrant('provider/work');
        expect(afterRevokeSync.synced).toEqual([]);
        expect(afterRevokeSync.denied).toEqual(['provider/work']);
      } finally {
        await Promise.allSettled([cfgA?.close(), cfgB?.close()]);
        await Promise.allSettled([svcA.close(), svcB.close()]);
        await server.close();
      }
    }, 30_000);
  },
);
