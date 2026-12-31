import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Identity, Network } from '../contracts.ts';
import type { IdentityChangeEvent, NetworkObservationEvent, NetworkService, NetworkStatus } from '../network/index.ts';
import { createReplica } from '../replica/index.ts';
import { createFolioHostedClient, createMonitor } from './index.ts';

const FOLIO_SERVER_BIN = process.env.YURI_FOLIO_SERVER_BIN ?? '';
const FOLIO_LIB_PATH = process.env.YURI_FOLIO_LIB_PATH ?? '';
const FOLIO_SDK_PATH = process.env.YURI_FOLIO_SDK_PATH ?? '';

const HAS_REAL_F6_AND_FOLIO = Boolean(
  FOLIO_SERVER_BIN &&
    existsSync(FOLIO_SERVER_BIN) &&
    ((FOLIO_LIB_PATH && existsSync(FOLIO_LIB_PATH)) || (FOLIO_SDK_PATH && existsSync(FOLIO_SDK_PATH))),
);

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'swarm-hosted-s18-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startRealFolioServer(workDir: string): Promise<{
  url: string;
  adminUrl: string;
  adminToken: string;
  folioDir: string;
  stop: () => Promise<void>;
}> {
  const folioDir = path.join(workDir, 'folio-data');
  const adminToken = crypto.randomBytes(24).toString('hex');
  const adminTokenFile = path.join(workDir, 'admin.token');
  await writeFile(adminTokenFile, `${adminToken}\n`, { mode: 0o600 });

  const child: ChildProcessWithoutNullStreams = spawn(FOLIO_SERVER_BIN, [], {
    env: {
      PATH: process.env.PATH,
      FOLIO_DIR: folioDir,
      FOLIO_HOST: '127.0.0.1',
      FOLIO_PORT: '0',
      FOLIO_ADMIN_HOST: '127.0.0.1',
      FOLIO_ADMIN_PORT: '0',
      FOLIO_ADMIN_TOKEN_FILE: adminTokenFile,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const startup = await new Promise<{ url: string; adminUrl: string }>((resolve, reject) => {
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`folio-server startup timed out: ${errBuf}`));
    }, 10_000);

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        try {
          const parsed = JSON.parse(buf.slice(0, idx).trim()) as { url?: string; adminUrl?: string };
          if (parsed.url && parsed.adminUrl) {
            clearTimeout(timer);
            resolve({ url: parsed.url, adminUrl: parsed.adminUrl });
          }
        } catch {
          // wait
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errBuf += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`folio-server exited early with code ${code}: ${errBuf}`));
    });
  });

  return {
    url: startup.url,
    adminUrl: startup.adminUrl,
    adminToken,
    folioDir,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 3000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

function makeSpaceIdentity(deviceId: string, instanceId: string, accountId = 'acct-s18'): Identity {
  return {
    issuerId: 'issuer-s18',
    accountId,
    networkId: 'net-s18',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

function makeOfflinePeerEnv(self: Identity, name: string) {
  const identityListeners = new Set<(ev: IdentityChangeEvent) => void>();
  const obsListeners = new Set<(ev: NetworkObservationEvent) => void>();
  let connected = true;

  const network: Network = {
    self,
    list: () => [],
    publish: () => () => {},
    request: async () => new Response('offline', { status: 503 }),
  };

  const accounts: NetworkService = {
    ready: async () => {},
    status: async (): Promise<NetworkStatus> => ({
      available: true,
      connected,
      self: connected ? self : undefined,
      devices: connected ? [{ deviceId: self.deviceId, name, online: true, services: ['folio'] }] : [],
    }),
    account: {} as NetworkService['account'],
    getNetwork: () => null,
    requireNetwork: () => {
      throw new Error('offline');
    },
    onIdentityChange: (listener) => {
      identityListeners.add(listener);
      return () => {
        identityListeners.delete(listener);
      };
    },
    observe: (listener) => {
      obsListeners.add(listener);
      return () => {
        obsListeners.delete(listener);
      };
    },
    getObservations: () => [],
    updateAccessPolicy: () => {},
    setRelayTransit: async () => {},
    getRelayTransit: () => true,
    getAccessPolicy: () => ({ agentAccess: 'full' }),
    handleHttp: async () => new Response(null, { status: 404 }),
    close: async () => {},
  };

  return {
    network,
    accounts,
    emitIdentityChange(ev: IdentityChangeEvent) {
      if (!ev.identity) connected = false;
      for (const l of [...identityListeners]) l(ev);
    },
  };
}

async function readAllBlobFiles(dir: string): Promise<Buffer[]> {
  const out: Buffer[] = [];
  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (cur.endsWith(`${path.sep}blobs`)) {
        out.push(await readFile(full));
      }
    }
  }
  await walk(dir);
  return out;
}

describe.skipIf(!HAS_REAL_F6_AND_FOLIO)('S18: encrypted hosted small-data sync & complete checkpoint recovery', () => {
  it(
    'fails closed without encryption key, uploads encrypted small-data checkpoints only, restores staggered-online device B after A goes offline',
    async () => {
      const workDir = await makeTempDir();
      const server = await startRealFolioServer(workDir);
      try {
        const space = 'yuri_s18_staggered';
        const adminHeaders = {
          authorization: `Bearer ${server.adminToken}`,
          'content-type': 'application/json',
          'x-folio-protocol-version': '2',
        };

        expect(
          (
            await fetch(`${server.adminUrl}/v2/spaces`, {
              method: 'POST',
              headers: { ...adminHeaders, 'idempotency-key': 'sp-1' },
              body: JSON.stringify({ space, mode: 'hosted', maxBytes: 4 * 1024 * 1024 }),
            })
          ).status,
        ).toBe(201);

        const issueGrant = async (deviceId: string, actor: string, key: string) => {
          const res = await fetch(`${server.adminUrl}/v2/spaces/${space}/grants`, {
            method: 'POST',
            headers: { ...adminHeaders, 'idempotency-key': key },
            body: JSON.stringify({
              deviceId,
              actor,
              operations: ['read', 'write', 'checkpoint', 'delete'],
              scopes: ['*'],
            }),
          });
          expect(res.status).toBe(201);
          return (await res.json()) as { grantId: string; token: string };
        };

        const grantA = await issueGrant('dev-a', 'actor-a', 'grant-a');
        const grantB = await issueGrant('dev-b', 'actor-b', 'grant-b');
        const sharedRecoveryKey = crypto.randomBytes(32).toString('hex');

        // 0) Fail-closed: enabling hosted without any encryption key material MUST fail
        const idA = makeSpaceIdentity('dev-a', 'inst-a');
        const envA = makeOfflinePeerEnv(idA, 'Device-A');
        const repA = await createReplica({
          network: envA.network,
          dataDir: path.join(workDir, 'rep-a'),
          syncIntervalMs: 0,
        });
        const monitorNoKey = await createMonitor(
          { network: envA.network, replica: repA, dataDir: path.join(workDir, 'mon-nokey'), accounts: envA.accounts },
          {
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantA.token,
            }),
          },
        );
        try {
          const res = await monitorNoKey.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
            }),
            { principal: idA, signal: new AbortController().signal },
          );
          expect(res.status).toBe(400);
          expect(await res.json()).toMatchObject({ code: 'hosted_key_required' });
          expect(monitorNoKey.getPolicy().hostedEnabled).toBe(false);
        } finally {
          await monitorNoKey.close();
        }

        // 1) Device A writes small-data scopes (catalog, config) AND a non-hostable transcript body scope
        const secretTitle = 'TOP_SECRET_PROJECT_ALPHA_998877';
        const secretBody = 'RAW_TRANSCRIPT_BODY_MUST_NEVER_LEAVE_DEVICE_A';
        await repA.write('catalog', [{ key: 'project/alpha', value: JSON.stringify({ title: secretTitle }) }]);
        await repA.write('config:acct-s18:yuri', [{ key: 'doc', value: JSON.stringify({ theme: 'night' }) }]);
        await repA.write('transcript:sid-1', [{ key: 'turn/1', value: secretBody }]);
        const vectorACatalog = repA.vector('catalog');

        const monitorA = await createMonitor(
          { network: envA.network, replica: repA, dataDir: path.join(workDir, 'mon-a'), accounts: envA.accounts },
          {
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantA.token,
              recoveryKey: sharedRecoveryKey,
              chunkBytes: 128,
            }),
          },
        );

        try {
          const enableRes = await monitorA.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
            }),
            { principal: idA, signal: new AbortController().signal },
          );
          expect(enableRes.status).toBe(200);

          const push = await monitorA.pushHosted();
          expect(push.ok).toBe(true);
          expect(push.scopes.map((s) => s.scope).sort()).toEqual(['catalog', 'config:acct-s18:yuri']);
          // Transcript body scope must NEVER be hosted
          expect(push.scopes.some((s) => s.scope.startsWith('transcript:'))).toBe(false);

          // Inspect raw stored ciphertext blobs on F6 server disk: ZERO plaintext title/body/actor leakage!
          const blobs = await readAllBlobFiles(server.folioDir);
          expect(blobs.length).toBeGreaterThanOrEqual(4);
          for (const buf of blobs) {
            const asUtf8 = buf.toString('utf8');
            expect(asUtf8).not.toContain(secretTitle);
            expect(asUtf8).not.toContain(secretBody);
            expect(asUtf8).not.toContain('project/alpha');
            expect(asUtf8).not.toContain(repA.actorId);
          }

          // Inspect F6 server checkpoint list: server must NOT see plaintext semantic vector or transcript scope
          const cpListRes = await fetch(`${server.url}/v2/spaces/${space}/checkpoints`, {
            headers: { authorization: `Bearer ${grantB.token}`, 'x-folio-protocol-version': '2' },
          });
          const cpListText = await cpListRes.text();
          expect(cpListText).not.toContain(repA.actorId);
          expect(cpListText).not.toContain('transcript:sid-1');
        } finally {
          // Device A goes completely OFFLINE before Device B ever starts (staggered online!)
          await monitorA.close();
          await repA.close();
        }

        // 2) Device B comes online later with same recovery key and valid device grant -> restores complete checkpoints
        const idB = makeSpaceIdentity('dev-b', 'inst-b');
        const envB = makeOfflinePeerEnv(idB, 'Device-B');
        const repB = await createReplica({
          network: envB.network,
          dataDir: path.join(workDir, 'rep-b'),
          syncIntervalMs: 0,
        });
        const monitorB = await createMonitor(
          { network: envB.network, replica: repB, dataDir: path.join(workDir, 'mon-b'), accounts: envB.accounts },
          {
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantB.token,
              recoveryKey: sharedRecoveryKey,
            }),
          },
        );

        try {
          const restored = await monitorB.restoreFromHosted();
          expect(restored.ok).toBe(true);
          expect(restored.scopes.map((s) => s.scope).sort()).toEqual(['catalog', 'config:acct-s18:yuri']);
          expect(repB.get('catalog', 'project/alpha')).toEqual([JSON.stringify({ title: secretTitle })]);
          expect(repB.get('config:acct-s18:yuri', 'doc')).toEqual([JSON.stringify({ theme: 'night' })]);
          expect(repB.vector('catalog')).toEqual(vectorACatalog);
          // Single-source transcript was never hosted -> never falsely restored
          expect(repB.scopes()).not.toContain('transcript:sid-1');
        } finally {
          await monitorB.close();
          await repB.close();
        }
      } finally {
        await server.stop();
      }
    },
    30_000,
  );

  it(
    'preserves prior view & vector on missing F6 block or incomparable local edit, never reports false success, and blocks revoked/signed-out old account calls',
    async () => {
      const workDir = await makeTempDir();
      const server = await startRealFolioServer(workDir);
      try {
        const space = 'yuri_s18_faults';
        const adminHeaders = {
          authorization: `Bearer ${server.adminToken}`,
          'content-type': 'application/json',
          'x-folio-protocol-version': '2',
        };
        expect(
          (
            await fetch(`${server.adminUrl}/v2/spaces`, {
              method: 'POST',
              headers: { ...adminHeaders, 'idempotency-key': 'sp-faults' },
              body: JSON.stringify({ space, mode: 'hosted', maxBytes: 4 * 1024 * 1024 }),
            })
          ).status,
        ).toBe(201);

        const issueGrant = async (deviceId: string, actor: string, key: string) => {
          const res = await fetch(`${server.adminUrl}/v2/spaces/${space}/grants`, {
            method: 'POST',
            headers: { ...adminHeaders, 'idempotency-key': key },
            body: JSON.stringify({
              deviceId,
              actor,
              operations: ['read', 'write', 'checkpoint', 'delete'],
              scopes: ['*'],
            }),
          });
          return (await res.json()) as { grantId: string; token: string };
        };

        const grantA = await issueGrant('dev-a', 'actor-a', 'g-a');
        const grantB = await issueGrant('dev-b', 'actor-b', 'g-b');
        const sharedKey = crypto.randomBytes(32);

        const idA = makeSpaceIdentity('dev-a', 'inst-a');
        const envA = makeOfflinePeerEnv(idA, 'Device-A');
        const repA = await createReplica({ network: envA.network, dataDir: path.join(workDir, 'rep-a'), syncIntervalMs: 0 });
        const monitorA = await createMonitor(
          { network: envA.network, replica: repA, dataDir: path.join(workDir, 'mon-a'), accounts: envA.accounts },
          {
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantA.token,
              encryptionKey: sharedKey,
              chunkBytes: 64,
            }),
          },
        );

        const idB = makeSpaceIdentity('dev-b', 'inst-b');
        const envB = makeOfflinePeerEnv(idB, 'Device-B');
        const repB = await createReplica({ network: envB.network, dataDir: path.join(workDir, 'rep-b'), syncIntervalMs: 0 });
        const monitorB = await createMonitor(
          { network: envB.network, replica: repB, dataDir: path.join(workDir, 'mon-b'), accounts: envB.accounts },
          {
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantB.token,
              encryptionKey: sharedKey,
            }),
          },
        );

        try {
          // Establish baseline v1 on A -> push -> restore on B
          await monitorA.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
            }),
            { principal: idA, signal: new AbortController().signal },
          );
          await repA.write('catalog', [{ key: 'doc/1', value: 'v1-baseline' }]);
          expect((await monitorA.pushHosted('catalog')).ok).toBe(true);
          expect((await monitorB.restoreFromHosted('catalog')).ok).toBe(true);
          expect(repB.get('catalog', 'doc/1')).toEqual(['v1-baseline']);
          const baselineVector = repB.vector('catalog');

          // 1) Publish v2 on A, then force-delete one referenced ciphertext block on F6 server (simulate missing block!)
          await repA.write('catalog', [{ key: 'doc/1', value: 'v2-missing-block' }, { key: 'doc/2', value: 'v2-extra' }]);
          const pushV2 = await monitorA.pushHosted('catalog');
          expect(pushV2.ok).toBe(true);
          const cpV2Id = pushV2.scopes[0]!.checkpointId!;

          const cpV2Res = await fetch(`${server.url}/v2/spaces/${space}/checkpoints/${cpV2Id}`, {
            headers: { authorization: `Bearer ${grantA.token}`, 'x-folio-protocol-version': '2' },
          });
          const cpV2Json = (await cpV2Res.json()) as {
            manifest: { parts: Array<{ partId: string }> };
          };
          const victimBlockId = cpV2Json.manifest.parts[0]!.partId;
          const delRes = await fetch(`${server.url}/v2/spaces/${space}/blocks/${victimBlockId}?force=true`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${grantA.token}`, 'x-folio-protocol-version': '2' },
          });
          expect(delRes.status).toBe(200);

          // B attempts restore -> MUST fail honestly with missing_blocks and keep v1-baseline + baselineVector intact!
          const missingRestore = await monitorB.restoreFromHosted('catalog');
          expect(missingRestore.ok).toBe(false);
          expect(missingRestore.scopes[0]).toMatchObject({
            scope: 'catalog',
            ok: false,
            restored: false,
            code: 'missing_blocks',
            preservedVector: baselineVector,
          });
          expect(missingRestore.scopes[0]!.missingBlocks).toContain(victimBlockId);
          expect(repB.get('catalog', 'doc/1')).toEqual(['v1-baseline']);
          expect(repB.get('catalog', 'doc/2')).toEqual([]);
          expect(repB.vector('catalog')).toEqual(baselineVector);

          // 2) Publish intact v3 on A, while B makes an offline local write -> vectors become incomparable
          await repA.write('catalog', [{ key: 'doc/3', value: 'v3-complete' }]);
          expect((await monitorA.pushHosted('catalog')).ok).toBe(true);

          await repB.write('catalog', [{ key: 'doc/local-b', value: 'unsent-offline-branch' }]);
          const vectorWithOfflineB = repB.vector('catalog');

          const incompRestore = await monitorB.restoreFromHosted('catalog');
          expect(incompRestore.ok).toBe(false);
          expect(incompRestore.scopes[0]).toMatchObject({
            scope: 'catalog',
            ok: false,
            restored: false,
            code: 'incomparable_checkpoint',
            preservedVector: vectorWithOfflineB,
          });
          // B's local write and old vector MUST remain preserved
          expect(repB.get('catalog', 'doc/local-b')).toEqual(['unsent-offline-branch']);
          expect(repB.get('catalog', 'doc/1')).toEqual(['v1-baseline']);
          expect(repB.vector('catalog')).toEqual(vectorWithOfflineB);

          // 3) Revoke Device B grant on F6 -> restore/push MUST fail with 401/unauthorized, never false success
          const revokeRes = await fetch(`${server.adminUrl}/v2/spaces/${space}/grants/${grantB.grantId}`, {
            method: 'DELETE',
            headers: adminHeaders,
          });
          expect(revokeRes.status).toBe(200);

          const afterGrantRevoke = await monitorB.restoreFromHosted('catalog');
          expect(afterGrantRevoke.ok).toBe(false);
          expect(afterGrantRevoke.scopes[0]?.restored ?? false).toBe(false);
          expect(repB.vector('catalog')).toEqual(vectorWithOfflineB);

          // 4) Account signOut / revoke via onIdentityChange MUST fence old monitor & block all old-account calls
          envA.emitIdentityChange({
            identity: null,
            previous: idA,
            reason: 'signed_out',
            network: null,
          });

          const callerA = { principal: idA, signal: new AbortController().signal };
          expect((await monitorA.handle(new Request('http://local/api/yuri/swarm/sync/status'), callerA)).status).toBe(403);
          expect((await monitorA.handle(new Request('http://local/api/yuri/swarm/services'), callerA)).status).toBe(403);
          expect((await monitorA.handle(new Request('http://local/api/yuri/swarm/traffic'), callerA)).status).toBe(403);
          expect(
            (
              await monitorA.handle(
                new Request('http://local/api/yuri/swarm/sync/policy', {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ paused: true }),
                }),
                callerA,
              )
            ).status,
          ).toBe(403);
          await expect(monitorA.pushHosted('catalog')).rejects.toThrow(/signed_out|revoked|fenced/i);
          await expect(monitorA.restoreFromHosted('catalog')).rejects.toThrow(/signed_out|revoked|fenced/i);

          // Account switch / device revoke also fences monitorB
          envB.emitIdentityChange({
            identity: makeSpaceIdentity('dev-b', 'inst-b', 'acct-other'),
            previous: idB,
            reason: 'revoked',
            network: null,
          });
          const callerB = { principal: idB, signal: new AbortController().signal };
          expect((await monitorB.handle(new Request('http://local/api/yuri/swarm/sync/status'), callerB)).status).toBe(403);
          await expect(monitorB.restoreFromHosted('catalog')).rejects.toThrow(/revoked|identity_changed|fenced/i);
        } finally {
          await monitorA.close();
          await monitorB.close();
          await repA.close();
          await repB.close();
        }
      } finally {
        await server.stop();
      }
    },
    30_000,
  );

  it(
    'supports multi-generation staggered handoff A->B->A with restart durability, HTTP hosted endpoints, wrong-key/tamper rejection, and zeroized credentials after sign-out',
    async () => {
      const workDir = await makeTempDir();
      const server = await startRealFolioServer(workDir);
      try {
        const space = 'yuri_s18_handoff';
        const adminHeaders = {
          authorization: `Bearer ${server.adminToken}`,
          'content-type': 'application/json',
          'x-folio-protocol-version': '2',
        };
        expect(
          (
            await fetch(`${server.adminUrl}/v2/spaces`, {
              method: 'POST',
              headers: { ...adminHeaders, 'idempotency-key': 'sp-handoff' },
              body: JSON.stringify({ space, mode: 'hosted', maxBytes: 4 * 1024 * 1024 }),
            })
          ).status,
        ).toBe(201);

        const issueGrant = async (deviceId: string, actor: string, key: string) => {
          const res = await fetch(`${server.adminUrl}/v2/spaces/${space}/grants`, {
            method: 'POST',
            headers: { ...adminHeaders, 'idempotency-key': key },
            body: JSON.stringify({
              deviceId,
              actor,
              operations: ['read', 'write', 'checkpoint', 'delete'],
              scopes: ['*'],
            }),
          });
          expect(res.status).toBe(201);
          return (await res.json()) as { grantId: string; token: string };
        };

        const grantA = await issueGrant('dev-a', 'actor-a', 'gh-a');
        const grantB = await issueGrant('dev-b', 'actor-b', 'gh-b');
        const sharedRecoveryKey = crypto.randomBytes(32).toString('hex');
        const wrongRecoveryKey = crypto.randomBytes(32).toString('hex');

        const repADir = path.join(workDir, 'rep-a');
        const repBDir = path.join(workDir, 'rep-b');
        const idA = makeSpaceIdentity('dev-a', 'inst-a');
        const idB = makeSpaceIdentity('dev-b', 'inst-b');

        // Phase 1: Device A writes and pushes via HTTP POST /api/yuri/swarm/sync/hosted/push, then shuts down
        const envA1 = makeOfflinePeerEnv(idA, 'Device-A');
        const repA1 = await createReplica({ network: envA1.network, dataDir: repADir, syncIntervalMs: 0 });
        const hostedA1 = createFolioHostedClient({
          baseUrl: server.url,
          space,
          deviceToken: grantA.token,
          recoveryKey: sharedRecoveryKey,
          chunkBytes: 128,
        });
        const monA1 = await createMonitor(
          { network: envA1.network, replica: repA1, dataDir: path.join(workDir, 'mon-a1'), accounts: envA1.accounts },
          { hosted: hostedA1 },
        );
        try {
          const callerA = { principal: idA, signal: new AbortController().signal };
          expect(
            (
              await monA1.handle(
                new Request('http://local/api/yuri/swarm/sync/policy', {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
                }),
                callerA,
              )
            ).status,
          ).toBe(200);
          await repA1.write('catalog', [{ key: 'project/1', value: 'from-A-v1' }]);

          const pushHttp = await monA1.handle(
            new Request('http://local/api/yuri/swarm/sync/hosted/push', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ scope: 'catalog' }),
            }),
            callerA,
          );
          expect(pushHttp.status).toBe(200);
          expect(await pushHttp.json()).toMatchObject({ ok: true });
        } finally {
          await monA1.close();
          await repA1.close();
        }

        // Phase 2: Wrong recovery key on B fails with 422 and never installs fake state
        const envBWrong = makeOfflinePeerEnv(idB, 'Device-B');
        const repBWrong = await createReplica({ network: envBWrong.network, dataDir: repBDir, syncIntervalMs: 0 });
        const monBWrong = await createMonitor(
          { network: envBWrong.network, replica: repBWrong, dataDir: path.join(workDir, 'mon-b-wrong'), accounts: envBWrong.accounts },
          {
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantB.token,
              recoveryKey: wrongRecoveryKey,
            }),
          },
        );
        try {
          const callerB = { principal: idB, signal: new AbortController().signal };
          const wrongRes = await monBWrong.handle(
            new Request('http://local/api/yuri/swarm/sync/hosted/restore', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ scope: 'catalog' }),
            }),
            callerB,
          );
          expect(wrongRes.status).toBe(422);
          expect(await wrongRes.json()).toMatchObject({ ok: false });
          expect(repBWrong.get('catalog', 'project/1')).toEqual([]);
          expect(repBWrong.vector('catalog')).toEqual({});
        } finally {
          await monBWrong.close();
          await repBWrong.close();
        }

        // Phase 3: Device B comes online with correct key, restores A's checkpoint via HTTP, continues writing, pushes gen 2, shuts down
        let vectorAfterB!: Record<string, number>;
        const envB1 = makeOfflinePeerEnv(idB, 'Device-B');
        const repB1 = await createReplica({ network: envB1.network, dataDir: repBDir, syncIntervalMs: 0 });
        const monB1 = await createMonitor(
          { network: envB1.network, replica: repB1, dataDir: path.join(workDir, 'mon-b1'), accounts: envB1.accounts },
          {
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantB.token,
              recoveryKey: sharedRecoveryKey,
              chunkBytes: 128,
            }),
          },
        );
        try {
          const callerB = { principal: idB, signal: new AbortController().signal };
          const restoreHttp = await monB1.handle(
            new Request('http://local/api/yuri/swarm/sync/hosted/restore', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ scope: 'catalog' }),
            }),
            callerB,
          );
          expect(restoreHttp.status).toBe(200);
          expect(repB1.get('catalog', 'project/1')).toEqual(['from-A-v1']);

          // Enable hosted on B and append causal continuation write from B's actor
          await monB1.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
            }),
            callerB,
          );
          await repB1.write('catalog', [
            { key: 'project/1', value: 'from-B-v2' },
            { key: 'project/2', value: 'added-by-B' },
          ]);
          vectorAfterB = repB1.vector('catalog');
          expect((await monB1.pushHosted('catalog')).ok).toBe(true);
        } finally {
          await monB1.close();
          await repB1.close();
        }

        // Phase 4: Device A comes back online after B went offline -> restores B's continuation checkpoint & verifies signOut zeroizes hosted client
        const envA2 = makeOfflinePeerEnv(idA, 'Device-A');
        const repA2 = await createReplica({ network: envA2.network, dataDir: repADir, syncIntervalMs: 0 });
        const hostedA2 = createFolioHostedClient({
          baseUrl: server.url,
          space,
          deviceToken: grantA.token,
          recoveryKey: sharedRecoveryKey,
        });
        const monA2 = await createMonitor(
          { network: envA2.network, replica: repA2, dataDir: path.join(workDir, 'mon-a2'), accounts: envA2.accounts },
          { hosted: hostedA2 },
        );
        try {
          const restoredOnA = await monA2.restoreFromHosted('catalog');
          expect(restoredOnA.ok).toBe(true);
          expect(repA2.get('catalog', 'project/1')).toEqual(['from-B-v2']);
          expect(repA2.get('catalog', 'project/2')).toEqual(['added-by-B']);
          expect(repA2.vector('catalog')).toEqual(vectorAfterB);

          // Sign out A -> hostedClient is zeroized and old HTTP hosted routes return 403
          envA2.emitIdentityChange({
            identity: null,
            previous: idA,
            reason: 'signed_out',
            network: null,
          });
          const statusAfterSignOut = await hostedA2.getStatus();
          expect(statusAfterSignOut).toEqual({ reachable: false, reason: 'hosted_credentials_cleared' });
          const callerA = { principal: idA, signal: new AbortController().signal };
          const postPushAfterSignOut = await monA2.handle(
            new Request('http://local/api/yuri/swarm/sync/hosted/push', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            }),
            callerA,
          );
          expect(postPushAfterSignOut.status).toBe(403);
        } finally {
          await monA2.close();
          await repA2.close();
        }
      } finally {
        await server.stop();
      }
    },
    30_000,
  );
});
