import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  const dir = await mkdtemp(path.join(tmpdir(), 'swarm-hosted-sync-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function startRealFolioServer(workDir: string): Promise<{
  url: string;
  adminUrl: string;
  adminToken: string;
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

function makeSpaceIdentity(deviceId: string, instanceId: string, accountId = 'acct-sync'): Identity {
  return {
    issuerId: 'issuer-sync',
    accountId,
    networkId: 'net-sync',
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

interface RecordedFetch {
  readonly method: string;
  readonly pathname: string;
}

function createCountingFetch(): {
  readonly calls: RecordedFetch[];
  readonly fetchFn: typeof fetch;
  reset(): void;
} {
  const calls: RecordedFetch[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    calls.push({ method, pathname: new URL(urlStr).pathname });
    return await fetch(input, init);
  }) as typeof fetch;
  return {
    calls,
    fetchFn,
    reset() {
      calls.length = 0;
    },
  };
}

describe.skipIf(!HAS_REAL_F6_AND_FOLIO)('S18: reusable syncHosted & coalesced background hosted sync', () => {
  it(
    'makes zero requests/polling when disabled, auto-syncs on explicit enable, coalesces burst foreground writes, and skips no-op re-uploads across restarts',
    async () => {
      const workDir = await makeTempDir();
      const server = await startRealFolioServer(workDir);
      try {
        const space = 'yuri_sync_hosted_coalesce';
        const adminHeaders = {
          authorization: `Bearer ${server.adminToken}`,
          'content-type': 'application/json',
          'x-folio-protocol-version': '2',
        };
        expect(
          (
            await fetch(`${server.adminUrl}/v2/spaces`, {
              method: 'POST',
              headers: { ...adminHeaders, 'idempotency-key': 'sp-c1' },
              body: JSON.stringify({ space, mode: 'hosted', maxBytes: 4 * 1024 * 1024 }),
            })
          ).status,
        ).toBe(201);

        const grantRes = await fetch(`${server.adminUrl}/v2/spaces/${space}/grants`, {
          method: 'POST',
          headers: { ...adminHeaders, 'idempotency-key': 'g-a' },
          body: JSON.stringify({
            deviceId: 'dev-a',
            actor: 'actor-a',
            operations: ['read', 'write', 'checkpoint', 'delete'],
            scopes: ['*'],
          }),
        });
        const grantA = (await grantRes.json()) as { grantId: string; token: string };
        const key = crypto.randomBytes(32).toString('hex');
        const counter = createCountingFetch();

        const idA = makeSpaceIdentity('dev-a', 'inst-a');
        const envA = makeOfflinePeerEnv(idA, 'Device-A');
        const repADir = path.join(workDir, 'rep-a');
        const monADir = path.join(workDir, 'mon-a');
        const repA = await createReplica({ network: envA.network, dataDir: repADir, syncIntervalMs: 0 });
        const monA = await createMonitor(
          { network: envA.network, replica: repA, dataDir: monADir, accounts: envA.accounts },
          {
            hostedSyncDebounceMs: 40,
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantA.token,
              recoveryKey: key,
              chunkBytes: 128,
              fetchFn: counter.fetchFn,
            }),
          },
        );

        try {
          // 1) Hosted disabled -> local writes, waiting, and manual syncHosted() emit ZERO F6 HTTP requests!
          await repA.write('catalog', [{ key: 'p/0', value: 'initial' }]);
          await sleep(140);
          const disabledSync = await monA.syncHosted();
          expect(disabledSync).toMatchObject({ ok: false, skipped: true, code: 'hosted_not_enabled', scopes: [] });
          const callerA = { principal: idA, signal: new AbortController().signal };
          const disabledHttp = await monA.handle(
            new Request('http://local/api/yuri/swarm/sync/hosted/sync', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            }),
            callerA,
          );
          expect(disabledHttp.status).toBe(409);
          expect(counter.calls).toEqual([]);

          // 2) Explicitly enable hosted -> triggers first background sync automatically
          const enableRes = await monA.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
            }),
            callerA,
          );
          expect(enableRes.status).toBe(200);

          await waitFor(() =>
            counter.calls.some((c) => c.method === 'POST' && c.pathname.endsWith('/checkpoints')),
          );
          const cpPostsAfterEnable = counter.calls.filter(
            (c) => c.method === 'POST' && c.pathname.endsWith('/checkpoints'),
          ).length;
          expect(cpPostsAfterEnable).toBe(1);

          // 3) Burst foreground writes within debounce window coalesce into a SINGLE checkpoint publish
          counter.reset();
          await repA.write('catalog', [{ key: 'p/1', value: 'burst-1' }]);
          await repA.write('catalog', [{ key: 'p/2', value: 'burst-2' }]);
          await repA.write('catalog', [{ key: 'p/3', value: 'burst-3' }]);
          await repA.write('catalog', [{ key: 'p/4', value: 'burst-4' }]);
          await repA.write('catalog', [{ key: 'p/5', value: 'burst-5' }]);
          // Non-hostable transcript write must never trigger hosted upload
          await repA.write('transcript:sid-1', [{ key: 't/1', value: 'private-body' }]);

          await waitFor(() =>
            counter.calls.some((c) => c.method === 'POST' && c.pathname.endsWith('/checkpoints')),
          );
          await sleep(120);
          const burstCheckpointPosts = counter.calls.filter(
            (c) => c.method === 'POST' && c.pathname.endsWith('/checkpoints'),
          );
          expect(burstCheckpointPosts.length).toBe(1);

          // 4) Manual syncHosted() & HTTP /sync/hosted/sync when nothing changed -> NO-OP, zero PUT/POST to F6
          counter.reset();
          const noopRes = await monA.syncHosted('catalog');
          expect(noopRes.ok).toBe(true);
          expect(noopRes.scopes).toEqual([
            expect.objectContaining({ scope: 'catalog', action: 'noop', ok: true }),
          ]);
          const noopHttp = await monA.handle(
            new Request('http://local/api/yuri/swarm/sync/hosted/sync', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ scope: 'catalog' }),
            }),
            callerA,
          );
          expect(noopHttp.status).toBe(200);
          expect(await noopHttp.json()).toMatchObject({
            ok: true,
            scopes: [expect.objectContaining({ scope: 'catalog', action: 'noop', ok: true })],
          });
          expect(counter.calls.some((c) => c.method === 'PUT' || c.method === 'POST')).toBe(false);
        } finally {
          await monA.close();
          await repA.close();
        }

        // 5) Restart with persisted hostedEnabled=true & unchanged state -> initial sync is NO-OP (zero uploads/downloads)
        counter.reset();
        const repA2 = await createReplica({ network: envA.network, dataDir: repADir, syncIntervalMs: 0 });
        const monA2 = await createMonitor(
          { network: envA.network, replica: repA2, dataDir: monADir, accounts: envA.accounts },
          {
            hostedSyncDebounceMs: 40,
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantA.token,
              recoveryKey: key,
              fetchFn: counter.fetchFn,
            }),
          },
        );
        try {
          await waitFor(() =>
            counter.calls.some((c) => c.method === 'GET' && c.pathname.endsWith('/checkpoints')),
          );
          await sleep(120);
          // Only checked checkpoint list; ZERO block GETs, ZERO block PUTs, ZERO checkpoint POSTs!
          expect(counter.calls.some((c) => c.pathname.includes('/blocks/'))).toBe(false);
          expect(counter.calls.some((c) => c.method === 'POST')).toBe(false);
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

  it(
    'restores existing cloud data on empty local device without overwriting cloud or recursively re-uploading, and blocks incomparable push, missing-block overwrite, paused sync, and revoked/signed-out sync',
    async () => {
      const workDir = await makeTempDir();
      const server = await startRealFolioServer(workDir);
      try {
        const space = 'yuri_sync_hosted_safety';
        const adminHeaders = {
          authorization: `Bearer ${server.adminToken}`,
          'content-type': 'application/json',
          'x-folio-protocol-version': '2',
        };
        expect(
          (
            await fetch(`${server.adminUrl}/v2/spaces`, {
              method: 'POST',
              headers: { ...adminHeaders, 'idempotency-key': 'sp-safe' },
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

        const grantA = await issueGrant('dev-a', 'actor-a', 'gs-a');
        const grantB = await issueGrant('dev-b', 'actor-b', 'gs-b');
        const grantC = await issueGrant('dev-c', 'actor-c', 'gs-c');
        const key = crypto.randomBytes(32).toString('hex');

        // 1) Device A publishes initial catalog data to F6 and goes offline
        const idA = makeSpaceIdentity('dev-a', 'inst-a');
        const envA = makeOfflinePeerEnv(idA, 'Device-A');
        const repA = await createReplica({ network: envA.network, dataDir: path.join(workDir, 'rep-a'), syncIntervalMs: 0 });
        const monA = await createMonitor(
          { network: envA.network, replica: repA, dataDir: path.join(workDir, 'mon-a'), accounts: envA.accounts },
          {
            hostedSyncDebounceMs: 30,
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantA.token,
              recoveryKey: key,
              chunkBytes: 64,
            }),
          },
        );
        let vectorA1!: Record<string, number>;
        try {
          await monA.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
            }),
            { principal: idA, signal: new AbortController().signal },
          );
          await repA.write('catalog', [{ key: 'proj/1', value: 'cloud-v1' }]);
          vectorA1 = repA.vector('catalog');
          const syncA1 = await monA.syncHosted('catalog');
          expect(syncA1.ok).toBe(true);
          expect(syncA1.scopes[0]).toMatchObject({ scope: 'catalog', action: 'pushed', ok: true });
        } finally {
          await monA.close();
          await repA.close();
        }

        // 2) Empty Device B enables hosted -> MUST restore cloud-v1, NEVER overwrite cloud with empty local,
        //    and NEVER recursively re-upload after installing checkpoint!
        const counterB = createCountingFetch();
        const idB = makeSpaceIdentity('dev-b', 'inst-b');
        const envB = makeOfflinePeerEnv(idB, 'Device-B');
        const repB = await createReplica({ network: envB.network, dataDir: path.join(workDir, 'rep-b'), syncIntervalMs: 0 });
        const monB = await createMonitor(
          { network: envB.network, replica: repB, dataDir: path.join(workDir, 'mon-b'), accounts: envB.accounts },
          {
            hostedSyncDebounceMs: 30,
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantB.token,
              recoveryKey: key,
              chunkBytes: 64,
              fetchFn: counterB.fetchFn,
            }),
          },
        );

        const idC = makeSpaceIdentity('dev-c', 'inst-c');
        const envC = makeOfflinePeerEnv(idC, 'Device-C');
        const repC = await createReplica({ network: envC.network, dataDir: path.join(workDir, 'rep-c'), syncIntervalMs: 0 });
        const monC = await createMonitor(
          { network: envC.network, replica: repC, dataDir: path.join(workDir, 'mon-c'), accounts: envC.accounts },
          {
            hostedSyncDebounceMs: 30,
            hosted: createFolioHostedClient({
              baseUrl: server.url,
              space,
              deviceToken: grantC.token,
              recoveryKey: key,
            }),
          },
        );

        try {
          const callerB = { principal: idB, signal: new AbortController().signal };
          expect(
            (
              await monB.handle(
                new Request('http://local/api/yuri/swarm/sync/policy', {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
                }),
                callerB,
              )
            ).status,
          ).toBe(200);

          await waitFor(() => repB.get('catalog', 'proj/1')[0] === 'cloud-v1');
          expect(repB.vector('catalog')).toEqual(vectorA1);

          // Wait > 4x debounce to prove installCheckpoint did NOT trigger a recursive re-upload!
          await sleep(160);
          expect(counterB.calls.some((c) => c.method === 'PUT' || c.method === 'POST')).toBe(false);

          // Also restore C to baseline cloud-v1 for missing-block test later
          await monC.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ hostedEnabled: true, hostedConfirmed: true }),
            }),
            { principal: idC, signal: new AbortController().signal },
          );
          await waitFor(() => repC.get('catalog', 'proj/1')[0] === 'cloud-v1');
          const baselineVectorC = repC.vector('catalog');

          // 3) Paused prevents background & manual syncHosted from issuing ANY F6 requests; unpausing flushes pending writes
          expect(
            (
              await monB.handle(
                new Request('http://local/api/yuri/swarm/sync/policy', {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ paused: true }),
                }),
                callerB,
              )
            ).status,
          ).toBe(200);

          counterB.reset();
          await repB.write('catalog', [{ key: 'proj/b', value: 'written-while-paused' }]);
          await sleep(120);
          const pausedManual = await monB.syncHosted('catalog');
          expect(pausedManual).toMatchObject({ ok: false, skipped: true, code: 'paused', scopes: [] });
          expect(counterB.calls).toEqual([]);

          // Unpause -> pending write automatically syncs and publishes v2
          expect(
            (
              await monB.handle(
                new Request('http://local/api/yuri/swarm/sync/policy', {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ paused: false }),
                }),
                callerB,
              )
            ).status,
          ).toBe(200);
          await waitFor(() =>
            counterB.calls.some((c) => c.method === 'POST' && c.pathname.endsWith('/checkpoints')),
          );

          // 4) Incomparable branch on C (C writes offline while B already pushed v2) -> syncHosted MUST reject conflict,
          //    NOT force-push over cloud and NOT overwrite C's local write!
          const cpBeforeConflict = (await (
            await fetch(`${server.url}/v2/spaces/${space}/checkpoints`, {
              headers: { authorization: `Bearer ${grantB.token}`, 'x-folio-protocol-version': '2' },
            })
          ).json()) as { revision: number; latestCheckpointId: string };

          // Pause C briefly so write doesn't race, then unpause & invoke syncHosted directly
          await monC.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ paused: true }),
            }),
            { principal: idC, signal: new AbortController().signal },
          );
          await repC.write('catalog', [{ key: 'proj/c-local', value: 'divergent-c' }]);
          const vectorDivergentC = repC.vector('catalog');
          await monC.handle(
            new Request('http://local/api/yuri/swarm/sync/policy', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ paused: false }),
            }),
            { principal: idC, signal: new AbortController().signal },
          );
          const conflictRes = await monC.syncHosted('catalog');
          expect(conflictRes.ok).toBe(false);
          expect(conflictRes.scopes[0]).toMatchObject({
            scope: 'catalog',
            action: 'conflict',
            ok: false,
            code: 'incomparable_checkpoint',
            preservedVector: vectorDivergentC,
          });
          expect(repC.get('catalog', 'proj/c-local')).toEqual(['divergent-c']);
          expect(repC.vector('catalog')).toEqual(vectorDivergentC);

          const cpAfterConflict = (await (
            await fetch(`${server.url}/v2/spaces/${space}/checkpoints`, {
              headers: { authorization: `Bearer ${grantB.token}`, 'x-folio-protocol-version': '2' },
            })
          ).json()) as { revision: number };
          expect(cpAfterConflict.revision).toBe(cpBeforeConflict.revision);

          // 5) Missing block in latest cloud checkpoint -> syncHosted MUST NOT overwrite old view or force-push
          const latestCpDetail = (await (
            await fetch(`${server.url}/v2/spaces/${space}/checkpoints/${cpBeforeConflict.latestCheckpointId}`, {
              headers: { authorization: `Bearer ${grantB.token}`, 'x-folio-protocol-version': '2' },
            })
          ).json()) as { manifest: { parts: Array<{ partId: string }> } };
          const victimPart = latestCpDetail.manifest.parts[0]!.partId;
          expect(
            (
              await fetch(`${server.url}/v2/spaces/${space}/blocks/${victimPart}?force=true`, {
                method: 'DELETE',
                headers: { authorization: `Bearer ${grantB.token}`, 'x-folio-protocol-version': '2' },
              })
            ).status,
          ).toBe(200);

          const missingRes = await monC.syncHosted('catalog');
          expect(missingRes.ok).toBe(false);
          expect(missingRes.scopes[0]).toMatchObject({
            scope: 'catalog',
            ok: false,
            code: 'missing_blocks',
            preservedVector: vectorDivergentC,
          });
          expect(repC.get('catalog', 'proj/1')).toEqual(['cloud-v1']);
          expect(repC.get('catalog', 'proj/c-local')).toEqual(['divergent-c']);
          expect(baselineVectorC).toBeDefined();

          // 6) Revocation / sign-out stops background sync immediately and blocks syncHosted with zero F6 traffic
          counterB.reset();
          envB.emitIdentityChange({
            identity: null,
            previous: idB,
            reason: 'revoked',
            network: null,
          });
          await repB.write('catalog', [{ key: 'proj/after-revoke', value: 'must-not-upload' }]);
          await sleep(120);
          await expect(monB.syncHosted('catalog')).rejects.toThrow(/revoked|fenced/i);
          expect(counterB.calls).toEqual([]);
        } finally {
          await monB.close();
          await monC.close();
          await repB.close();
          await repC.close();
        }
      } finally {
        await server.stop();
      }
    },
    30_000,
  );
});
