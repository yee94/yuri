import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNetworkService } from './index.ts';
import type { Identity } from '../contracts.ts';
import { createEncryptedFileKeyStore, ensurePersistentInstanceId } from './keystore.ts';
import { sdkSessionKey } from './pending-join.ts';

const REAL_SDK_PATH = process.env.YURI_TANDEM_SDK_PATH;
const REAL_NATIVE_LIB = process.env.YURI_TANDEM_NATIVE_LIB ?? process.env.TANDEM_SDK_LIB_PATH;
const HAS_REAL_SDK = Boolean(REAL_SDK_PATH && fs.existsSync(REAL_SDK_PATH) && (!REAL_NATIVE_LIB || fs.existsSync(REAL_NATIVE_LIB)));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-real-sdk-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(!HAS_REAL_SDK)('Real Tandem Native SDK integration (Blood FFI + TCP + Encrypted Relay)', () => {
  for (const hops of [1, 2]) {
    it(`YR01 default device forwarding works with ${hops} relay(s) and no operator link`, async () => {
      const { TandemDirectoryServer } = await import(pathToFileURL(REAL_SDK_PATH!).href);
      const order: string[] = [];
      const server = await TandemDirectoryServer.start({
        host: '127.0.0.1', port: 0, nativeLibPath: REAL_NATIVE_LIB, allowSelfRegistration: true, link: false,
        allowRelayEdge: (a: Identity, b: Identity) => {
          const i = order.indexOf(a.deviceId);
          const j = order.indexOf(b.deviceId);
          return i >= 0 && j >= 0 && Math.abs(i - j) === 1;
        },
      });
      const members: ReturnType<typeof createNetworkService>[] = [];
      const open = async (listen: boolean) => {
        const service = createNetworkService({ dataDir: await makeTempDir(), appId: 'yuri',
          profile: { directoryUrl: server.directoryUrl, issuerId: server.issuerId, enableDirectListen: listen },
          sdkModulePath: REAL_SDK_PATH, nativeLibraryPath: REAL_NATIVE_LIB });
        members.push(service);
        return service;
      };
      try {
        const a = await open(false);
        const accountId = `default-relay-${hops}`;
        const { networkId } = await a.account.register({ accountId });
        const source = a.requireNetwork();
        order.push(source.self.deviceId);
        for (let i = 0; i <= hops; i++) {
          const node = await open(i < hops);
          const requestId = `admit-${i}`;
          const status = await a.status();
          await node.account.signIn({ accountId, networkId, requestId });
          await a.account.approve({ joinRequestId: requestId, expectedEpoch: status.membershipEpoch! });
          await node.account.claimDecision({ joinRequestId: requestId });
          order.push(node.requireNetwork().self.deviceId);
        }
        const target = members.at(-1)!.requireNetwork();
        let received = 0;
        target.publish('provider', {}, async (_req, { principal }) => {
          received++;
          return Response.json({ from: principal.deviceId });
        });
        await target.flushPublications();
        const offers = await source.syncService('provider');
        expect(offers.map(o => o.deviceId)).toEqual([target.self.deviceId]);
        const routes: string[] = [];
        const response = await source.request(offers, new Request('http://swarm.local/test'), route => routes.push(route));
        expect(await response.json()).toEqual({ from: source.self.deviceId });
        expect(routes).toEqual(['relay']);
        expect(received).toBe(1);
        for (const forwarder of members.slice(1, -1)) {
          const { relay } = await forwarder.status();
          expect(relay?.serveRelay).toBe(true);
          expect(relay?.wireBytesTx).toBeGreaterThan(0);
          expect(relay?.wireBytesRx).toBeGreaterThan(0);
        }
        expect(source.trafficSample?.().active).toBe(0);
        const costs = source.estimate?.(offers, { goal: 'bulk', direction: 'receive' });
        expect(costs?.[0]?.sharedBudgetRef).toMatch(/^[\w-]{1,64}$/);
        await a.setRelayTransit(false);
        expect(source.estimate?.(offers, { goal: 'bulk', direction: 'receive' })).toEqual([]);
        await expect(source.request(offers, new Request('http://swarm.local/disabled'))).rejects.toMatchObject({ code: 'unavailable' });
        expect(received).toBe(1);
      } finally {
        await Promise.allSettled(members.map(node => node.close()));
        await server.close();
      }
    }, 30000);
  }

  it('reopens a denied saved session for login without losing the device identity', async () => {
    const { TandemDirectoryServer } = await import(pathToFileURL(REAL_SDK_PATH!).href);
    const server = await TandemDirectoryServer.start({ host: '127.0.0.1', port: 0, nativeLibPath: REAL_NATIVE_LIB, allowSelfRegistration: true });
    const profile = { directoryUrl: server.directoryUrl, issuerId: server.issuerId };
    const opts = { appId: 'yuri', profile, sdkModulePath: REAL_SDK_PATH, nativeLibraryPath: REAL_NATIVE_LIB };
    const dataDir = await makeTempDir();
    const issuer = createNetworkService({ ...opts, dataDir: await makeTempDir() });
    const client = createNetworkService({ ...opts, dataDir });
    try {
      const owner = await issuer.account.register({ accountId: 'owner' });
      const instanceId = await ensurePersistentInstanceId(dataDir, opts.appId);
      const store = createEncryptedFileKeyStore({ dataDir, instanceId, appId: opts.appId });
      const session = sdkSessionKey(opts.appId, profile.issuerId, instanceId);
      await store.set(session, new TextEncoder().encode(JSON.stringify({ accountId: 'owner', networkId: owner.networkId, appGrant: 'invalid' })));
      await store.set('tandem.session.grant', new TextEncoder().encode('invalid'));
      expect(await client.status()).toMatchObject({ accountState: 'signed_out', reason: 'denied' });
      expect(await store.get('tandem.session.grant')).not.toBeNull();
      const { ticket } = await issuer.account.createLoginTicket();
      const joined = await client.account.redeemLoginTicket({ ticket, issuerId: profile.issuerId });
      expect(joined.state).toBe('pending');
      const joinRequestId = joined.joinRequest!.requestId;
      await issuer.account.approve({ joinRequestId, expectedEpoch: owner.membershipEpoch });
      await client.account.claimDecision({ joinRequestId });
      expect(await client.status()).toMatchObject({ connected: true, self: { instanceId, accountId: 'owner' } });
    } finally {
      await Promise.all([issuer.close(), client.close()]);
      await server.close();
    }
  });

  it('enrolls a fresh computer, pins the directory, and requires approval on a second computer', async () => {
    const { TandemDirectoryServer } = await import(pathToFileURL(REAL_SDK_PATH!).href);
    const server = await TandemDirectoryServer.start({ host: '127.0.0.1', port: 0, nativeLibPath: REAL_NATIVE_LIB, allowSelfRegistration: true });
    const options = { appId: 'yuri', sdkModulePath: REAL_SDK_PATH, nativeLibraryPath: REAL_NATIVE_LIB };
    const dataDir = await makeTempDir();
    let a = createNetworkService({ ...options, dataDir });
    const secondDir = await makeTempDir();
    const secondPin = path.join(secondDir, 'tandem-deployment', 'profile.json');
    const b = createNetworkService({ ...options, dataDir: secondDir });
    const send = (svc: typeof a, action: string, body: object) => svc.handleHttp(new Request(`http://localhost/api/yuri/swarm/account/${action}`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
    }));
    try {
      const directoryUrl = server.directoryUrl;
      const locked = await TandemDirectoryServer.start({ host: '127.0.0.1', port: 0, nativeLibPath: REAL_NATIVE_LIB, allowSelfRegistration: false });
      try {
        expect((await send(a, 'register', { trial: true, directoryUrl: locked.directoryUrl })).ok).toBe(false);
        expect((await a.status()).reason).toBe('profile_unconfigured');
        expect(fs.existsSync(path.join(dataDir, 'tandem-deployment', 'profile.json'))).toBe(false);
      } finally { await locked.close(); }
      const trials = await Promise.all([1, 2].map(() => send(a, 'register', { trial: true, directoryUrl })));
      expect(trials.filter(r => r.ok)).toHaveLength(1);
      const created = await trials.find(r => r.ok)!.json();
      expect(created.self.issuerId).toBe(server.issuerId);
      expect(a.getNetwork()?.firstDevice).toBe(true);
      expect(created.accountRecoveryKey.length).toBe(64);
      expect((await send(a, 'register', { trial: true })).ok).toBe(false);
      await a.close();
      a = createNetworkService({ ...options, dataDir });
      expect((await a.status()).connected).toBe(true);
      expect(a.getNetwork()?.firstDevice).toBe(true);
      const input = { directoryUrl, issuerId: server.issuerId, networkId: created.networkId, accountId: created.self.accountId };
      const previous = await TandemDirectoryServer.start({ host: '127.0.0.1', port: 0, nativeLibPath: REAL_NATIVE_LIB, allowSelfRegistration: true });
      try {
        expect((await send(b, 'register', { trial: true, directoryUrl: previous.directoryUrl })).ok).toBe(true);
        expect((await send(b, 'signIn', input)).ok).toBe(false);
        await b.account.signOut({ confirmRecoveryOrTransfer: true });
        const saved = await readFile(secondPin, 'utf8');
        expect((await send(b, 'signIn', { ...input, accountId: 'missing' })).ok).toBe(false);
        expect(await readFile(secondPin, 'utf8')).toBe(saved);
        expect((await b.status()).accountState).toBe('signed_out');
        expect((await send(b, 'signIn', { ...input, directoryUrl: previous.directoryUrl })).ok).toBe(false);
      } finally { await previous.close(); }
      expect((await send(b, 'signIn', { ...input, issuerId: 'f'.repeat(64) })).ok).toBe(false);
      const joined = await (await send(b, 'signIn', input)).json();
      expect(joined.state).toBe('pending');
      expect(JSON.parse(await readFile(secondPin, 'utf8'))).toMatchObject({ directoryUrl, issuerId: server.issuerId, enrolled: true });
      expect((await send(b, 'register', { trial: true })).ok).toBe(false);
      expect(b.getNetwork()).toBeNull();
      const joinRequestId = joined.joinRequest.requestId;
      await a.account.approve({ joinRequestId, expectedEpoch: created.membershipEpoch });
      expect((await b.account.claimDecision({ joinRequestId })).state).toBe('active');
      expect((await b.status()).self?.networkId).toBe(created.networkId);
      expect(b.getNetwork()?.firstDevice).toBe(false);
      const legacyDir = await makeTempDir();
      const file = path.join(legacyDir, 'tandem-deployment', 'profile.json');
      fs.mkdirSync(path.dirname(file));
      const trial = JSON.stringify({ directoryUrl: 'https://tandem.useyuri.top', issuerId: 'a'.repeat(64) });
      fs.writeFileSync(file, trial + '\n');
      vi.stubEnv('YURI_NSH_DESKTOP_APP_DATA', legacyDir);
      const legacy = createNetworkService({ ...options, dataDir: legacyDir });
      try {
        expect((await send(legacy, 'signIn', input)).ok).toBe(false);
        expect(await readFile(file, 'utf8')).toBe(trial + '\n');
        fs.writeFileSync(file, trial);
        expect(await (await send(legacy, 'signIn', input)).json()).toMatchObject({ state: 'pending' });
      } finally {
        vi.unstubAllEnvs();
        await legacy.close();
      }
    } finally {
      await Promise.all([a.close(), b.close()]);
      await server.close();
    }
  });
  it('connects real Tandem nodes via explicit sdkModulePath, runs account lifecycle, direct TCP + encrypted relay streaming SSE, and enforces zero plaintext credentials', async () => {
    const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
      TandemDirectoryServer: {
        start(opts: { host: string; port: number; nativeLibPath?: string; allowSelfRegistration?: boolean }): Promise<{
          directoryUrl: string;
          relayUrl: string;
          issuerId: string;
          close(): Promise<void>;
        }>;
      };
    };

    const server = await sdkMod.TandemDirectoryServer.start({
      host: '127.0.0.1',
      port: 0,
      nativeLibPath: REAL_NATIVE_LIB,
      allowSelfRegistration: true,
    });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();
    const dirX = await makeTempDir();

    const svcA = createNetworkService({
      dataDir: dirA,
      appId: 'yuri',
      deviceName: 'Real-Node-A',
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

    const svcB = createNetworkService({
      dataDir: dirB,
      appId: 'yuri',
      deviceName: 'Real-Node-B-Direct',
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

    const svcC = createNetworkService({
      dataDir: dirC,
      appId: 'yuri',
      deviceName: 'Real-Node-C-RelayOnly',
      sdkModulePath: REAL_SDK_PATH,
      nativeLibraryPath: REAL_NATIVE_LIB,
      profile: {
        directoryUrl: server.directoryUrl,
        relayUrl: server.relayUrl,
        issuerId: server.issuerId,
        enableDirectListen: false,
      },
      policy: { preloadServices: [] },
    });

    const svcX = createNetworkService({
      dataDir: dirX,
      appId: 'other-app',
      deviceName: 'Real-Node-X-CrossApp',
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

    try {
      // 1. Fresh status before sign-in
      const freshA = await svcA.status();
      expect(freshA).toMatchObject({ available: true, connected: false, devices: [] });

      // 2. Register A, join B (direct), C (relay-only), and X (other-app) via real Tandem approval flow
      const regA = await svcA.account.register({ requestId: 'real-reg-1', accountId: 'swarm-real-test' });
      expect(regA.state).toBe('active');
      expect(regA.membershipEpoch).toBe(1);

      const joinNode = async (target: typeof svcB, reqId: string, approver: typeof svcA) => {
        const si = await target.account.signIn({
          requestId: reqId,
          accountId: 'swarm-real-test',
          networkId: regA.networkId,
        });
        expect(si.state).toBe('pending');
        expect(target.getNetwork()).toBeNull();
        const st = await approver.status();
        await approver.account.approve({
          requestId: `app-${reqId}`,
          joinRequestId: reqId,
          expectedEpoch: st.membershipEpoch!,
        });
        const claimed = await target.account.claimDecision({ joinRequestId: reqId });
        expect(claimed.state).toBe('active');
      };

      await joinNode(svcB, 'real-join-b', svcA);
      await joinNode(svcC, 'real-join-c', svcA);
      await joinNode(svcX, 'real-join-x', svcA);

      const netA = svcA.requireNetwork();
      const netB = svcB.requireNetwork();
      const netC = svcC.requireNetwork();
      const netX = svcX.requireNetwork();

      // 3. Publish services across B (direct), C (relay-only), and X (other-app)
      const unsubB = netB.publish('catalog', { mode: 'direct' }, async (req, caller) => {
        const url = new URL(req.url);
        if (url.pathname === '/sse') {
          const enc = new TextEncoder();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(enc.encode(`data: direct-${caller.principal.instanceId}\n\n`));
                controller.enqueue(enc.encode('data: done\n\n'));
                controller.close();
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return Response.json({
          via: 'direct-B',
          callerInstance: caller.principal.instanceId,
          spoofed: req.headers.get('x-tandem-principal'),
          body: await req.text(),
        });
      });

      const unsubC = netC.publish('swarm.automation.worker', { mode: 'relay' }, async (req, caller) => {
        return Response.json({
          via: 'relay-C',
          callerInstance: caller.principal.instanceId,
          body: await req.text(),
        });
      });

      const unsubX = netX.publish('catalog', { mode: 'cross-app' }, async () => {
        return Response.json({ leaked: true });
      });

      await Promise.all([netB.flushPublications(), netC.flushPublications(), netX.flushPublications()]);

      // 4. App isolation: A discovers ONLY B's catalog, NEVER X's catalog
      const catalogOffers = await netA.syncService('catalog');
      expect(catalogOffers.length).toBe(1);
      expect(catalogOffers[0]!.instanceId).toBe(netB.self.instanceId);

      // 5. Real TCP direct HTTP + SSE request A -> B
      const directRes = await netA.request(
        catalogOffers,
        new Request('http://swarm.local/invoke', {
          method: 'POST',
          headers: { 'x-tandem-principal': 'spoofed' },
          body: 'hello-real-tcp',
        }),
      );
      expect(directRes.status).toBe(200);
      expect(await directRes.json()).toEqual({
        via: 'direct-B',
        callerInstance: netA.self.instanceId,
        spoofed: null,
        body: 'hello-real-tcp',
      });

      const sseRes = await netA.request(catalogOffers, new Request('http://swarm.local/sse'));
      expect(sseRes.headers.get('content-type')).toBe('text/event-stream');
      expect(await sseRes.text()).toBe(`data: direct-${netA.self.instanceId}\n\ndata: done\n\n`);

      // 6. Real encrypted relay (service-v1) request A -> C on swarm.automation.worker
      const workerOffers = await netA.syncService('swarm.automation.worker');
      expect(workerOffers.length).toBe(1);
      expect(workerOffers[0]!.instanceId).toBe(netC.self.instanceId);
      const relayRes = await netA.request(
        workerOffers,
        new Request('http://swarm.local/run', { method: 'POST', body: 'via-encrypted-relay' }),
      );
      expect(relayRes.status).toBe(200);
      expect(await relayRes.json()).toEqual({
        via: 'relay-C',
        callerInstance: netA.self.instanceId,
        body: 'via-encrypted-relay',
      });

      // 7. Verify encrypted keystore on disk contains ZERO plaintext grants/recovery keys
      const sealedDisk = await readFile(path.join(dirA, 'swarm', 'network', 'keystore.sealed.json'), 'utf8');
      expect(sealedDisk).not.toContain(regA.accountRecoveryKey);
      expect(sealedDisk).not.toContain('tandem.session');

      // 8. Verify sanitized T6 observations have ready/closed and ZERO raw URLs
      const observations = svcA.getObservations();
      expect(observations.some((e) => e.kind === 'ready')).toBe(true);
      expect(observations.some((e) => e.kind === 'closed')).toBe(true);
      for (const ev of observations) {
        const serialized = JSON.stringify(ev);
        expect(serialized).not.toContain('http://');
        expect(serialized).not.toContain('ws://');
      }

      // 9. Revoke B from A and sign out A cleanly
      const stBeforeRevoke = await svcA.status();
      await svcA.account.revoke({
        requestId: 'real-rev-b',
        targetDeviceId: netB.self.deviceId,
        expectedEpoch: stBeforeRevoke.membershipEpoch!,
      });
      await svcA.account.signOut({ confirmRecoveryOrTransfer: true });
      expect(svcA.getNetwork()).toBeNull();

      unsubB();
      unsubC();
      unsubX();
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcC.close(), svcX.close()]);
      await server.close();
    }
  });

  it('S06 & lifecycle: status.devices[].services lists folio, stopping A withdraws old offers from B/C, revoke proactively fires onIdentityChange(null) without status(), and restart restores valid account while blocking revoked account', async () => {
    const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
      TandemDirectoryServer: {
        start(opts: { host: string; port: number; nativeLibPath?: string; allowSelfRegistration?: boolean }): Promise<{
          directoryUrl: string;
          relayUrl: string;
          issuerId: string;
          close(): Promise<void>;
        }>;
      };
    };

    const server = await sdkMod.TandemDirectoryServer.start({
      host: '127.0.0.1',
      port: 0,
      nativeLibPath: REAL_NATIVE_LIB,
      allowSelfRegistration: true,
    });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();
    const dirD = await makeTempDir();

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
        policy: { preloadServices: ['folio', 'usage'] },
      });

    const svcA = makeSvc(dirA, 'S06-A');
    const svcB = makeSvc(dirB, 'S06-B');
    const svcC = makeSvc(dirC, 'S06-C');
    const svcD = makeSvc(dirD, 'S06-D');
    let svcBRestarted: ReturnType<typeof makeSvc> | null = null;
    let svcDRestarted: ReturnType<typeof makeSvc> | null = null;

    try {
      const regA = await svcA.account.register({ requestId: 's06-reg-a', accountId: 's06-acct' });

      const joinWithApprove = async (target: typeof svcB, reqId: string, approver: typeof svcA) => {
        const si = await target.account.signIn({
          requestId: reqId,
          accountId: 's06-acct',
          networkId: regA.networkId,
        });
        expect(si.state).toBe('pending');
        const st = await approver.status();
        await approver.account.approve({
          requestId: `app-${reqId}`,
          joinRequestId: reqId,
          expectedEpoch: st.membershipEpoch!,
        });
        const claimed = await target.account.claimDecision({ joinRequestId: reqId });
        expect(claimed.state).toBe('active');
      };

      await joinWithApprove(svcB, 's06-join-b', svcA);
      await joinWithApprove(svcC, 's06-join-c', svcA);
      await joinWithApprove(svcD, 's06-join-d', svcA);

      const netA = svcA.requireNetwork();
      const netB = svcB.requireNetwork();
      const netC = svcC.requireNetwork();

      // 1) A, B, C publish 'folio' and 'usage' -> status.devices[].services MUST NOT be empty!
      const unsubFolioA = netA.publish('folio', { node: 'A' }, async () => Response.json({ node: 'A' }));
      const unsubUsageA = netA.publish('usage', { node: 'A' }, async () => Response.json({ node: 'A' }));
      const unsubFolioB = netB.publish('folio', { node: 'B' }, async () => Response.json({ node: 'B' }));
      const unsubFolioC = netC.publish('folio', { node: 'C' }, async () => Response.json({ node: 'C' }));
      await Promise.all([netA.flushPublications(), netB.flushPublications(), netC.flushPublications()]);

      const stB = await svcB.status();
      const devAStatus = stB.devices.find((d) => d.deviceId === netA.self.deviceId);
      const devBStatus = stB.devices.find((d) => d.deviceId === netB.self.deviceId);
      const devCStatus = stB.devices.find((d) => d.deviceId === netC.self.deviceId);
      expect(devAStatus?.services).toContain('folio');
      expect(devAStatus?.services).toContain('usage');
      expect(devBStatus?.services).toContain('folio');
      expect(devCStatus?.services).toContain('folio');

      // Ensure B and C have already observed A's offer in list('folio')
      expect((await netB.syncService('folio')).some((o) => o.instanceId === netA.self.instanceId)).toBe(true);
      expect((await netC.syncService('folio')).some((o) => o.instanceId === netA.self.instanceId)).toBe(true);

      // 2) Stop A just like swarm/service.ts does (synchronous unpublish() followed immediately by close()!)
      unsubFolioA();
      unsubUsageA();
      await svcA.close();

      // Wait briefly for directory_changed push to reach B & C without manual syncService()!
      const waitUntil = async (cond: () => boolean, label: string, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (cond()) return;
          await new Promise((r) => setTimeout(r, 30));
        }
        throw new Error(`Timed out waiting for: ${label}`);
      };

      await waitUntil(
        () => !netB.list('folio').some((o) => o.instanceId === netA.self.instanceId),
        'B list(folio) to drop stopped node A offer',
      );
      await waitUntil(
        () => !netC.list('folio').some((o) => o.instanceId === netA.self.instanceId),
        'C list(folio) to drop stopped node A offer',
      );

      // B -> C request using netB.list('folio') MUST NOT select stopped node A
      const remoteOffersForB = netB.list('folio').filter((o) => o.instanceId !== netB.self.instanceId);
      expect(remoteOffersForB.map((o) => o.instanceId)).toEqual([netC.self.instanceId]);
      const bcRes = await netB.request(remoteOffersForB, new Request('http://swarm.local/sync'));
      expect(await bcRes.json()).toEqual({ node: 'C' });

      // status.devices on B must no longer advertise A's withdrawn services
      const stBAfterStop = await svcB.status();
      const devAAfterStop = stBAfterStop.devices.find((d) => d.deviceId === netA.self.deviceId);
      expect(devAAfterStop?.services ?? []).toEqual([]);

      // 3) Proactive revocation: B revokes C -> C MUST receive onIdentityChange(null, 'revoked') WITHOUT calling status()!
      let cRevokedReason: string | null = null;
      const cRevokedPromise = new Promise<void>((resolve) => {
        svcC.onIdentityChange((ev) => {
          if (ev.identity === null) {
            cRevokedReason = ev.reason;
            resolve();
          }
        });
      });

      const epochBeforeRevoke = (await svcB.status()).membershipEpoch!;
      await svcB.account.revoke({
        requestId: 's06-rev-c',
        targetDeviceId: netC.self.deviceId,
        expectedEpoch: epochBeforeRevoke,
      });

      await Promise.race([
        cRevokedPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('C did not receive proactive onIdentityChange(null) after revoke')), 2000)),
      ]);
      expect(cRevokedReason).toBe('revoked');
      expect(svcC.getNetwork()).toBeNull();

      // And B's directory immediately drops revoked C's offer
      expect(netB.list('folio').some((o) => o.deviceId === netC.self.deviceId)).toBe(false);

      // 4) Account restart (valid member B): close B and reopen with same dataDir -> auto-restores with identical deviceId/instanceId!
      const bDeviceIdBefore = netB.self.deviceId;
      const bInstanceIdBefore = netB.self.instanceId;
      unsubFolioB();
      unsubFolioC();
      await svcB.close();

      svcBRestarted = makeSvc(dirB, 'S06-B');
      const restoredEvents: string[] = [];
      svcBRestarted.onIdentityChange((ev) => {
        if (ev.identity) restoredEvents.push(ev.reason);
      });
      await svcBRestarted.ready();
      const restoredNetB = svcBRestarted.getNetwork();
      expect(restoredNetB).not.toBeNull();
      expect(restoredNetB!.self.deviceId).toBe(bDeviceIdBefore);
      expect(restoredNetB!.self.instanceId).toBe(bInstanceIdBefore);
      expect(restoredEvents).toContain('restored');
      expect((await svcBRestarted.status()).connected).toBe(true);

      // 5) Offline revocation + restart (D): stop D, B revokes D while D is stopped, restart D -> D MUST refuse restoration!
      const dDeviceId = svcD.requireNetwork().self.deviceId;
      await svcD.close();

      const epochForD = (await svcBRestarted.status()).membershipEpoch!;
      await svcBRestarted.account.revoke({
        requestId: 's06-rev-d-offline',
        targetDeviceId: dDeviceId,
        expectedEpoch: epochForD,
      });

      svcDRestarted = makeSvc(dirD, 'S06-D');
      await svcDRestarted.ready();
      expect(svcDRestarted.getNetwork()).toBeNull();
      const stDRestarted = await svcDRestarted.status();
      expect(stDRestarted.connected).toBe(false);
      expect(stDRestarted.reason).toBe('revoked');
    } finally {
      await Promise.allSettled([
        svcA.close(),
        svcB.close(),
        svcC.close(),
        svcD.close(),
        svcBRestarted?.close(),
        svcDRestarted?.close(),
      ]);
      await server.close();
    }
  });

  it('S06 full: kills in-flight SSE stream on revoke without calling status(), and preserves valid offlineDirect TCP during real coordinator outage', async () => {
    const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
      TandemDirectoryServer: {
        start(opts: { host: string; port: number; nativeLibPath?: string; allowSelfRegistration?: boolean }): Promise<{
          directoryUrl: string;
          relayUrl: string;
          issuerId: string;
          close(): Promise<void>;
        }>;
      };
    };

    const server = await sdkMod.TandemDirectoryServer.start({
      host: '127.0.0.1',
      port: 0,
      nativeLibPath: REAL_NATIVE_LIB,
      allowSelfRegistration: true,
    });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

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
        policy: {
          allowOfflineDirect: true,
          offlineGrantTtlMs: 120_000,
          preloadServices: ['folio'],
        },
      });

    const svcA = makeSvc(dirA, 'S06-Outage-A');
    const svcB = makeSvc(dirB, 'S06-Outage-B');
    const svcC = makeSvc(dirC, 'S06-Outage-C');
    let serverClosed = false;

    try {
      const regA = await svcA.account.register({ requestId: 's06-full-reg', accountId: 's06-outage-acct' });
      const join = async (target: typeof svcB, reqId: string) => {
        await target.account.signIn({ requestId: reqId, accountId: 's06-outage-acct', networkId: regA.networkId });
        const st = await svcA.status();
        await svcA.account.approve({ requestId: `app-${reqId}`, joinRequestId: reqId, expectedEpoch: st.membershipEpoch! });
        await target.account.claimDecision({ joinRequestId: reqId });
      };
      await join(svcB, 's06-full-b');
      await join(svcC, 's06-full-c');

      const netA = svcA.requireNetwork();
      const netB = svcB.requireNetwork();
      const netC = svcC.requireNetwork();

      // Publish long-lived SSE service on C and direct service on B
      let sseStarted!: () => void;
      const sseReady = new Promise<void>((r) => {
        sseStarted = r;
      });
      const unsubC = netC.publish('folio', { node: 'C' }, async (_req, caller) => {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode('data: live-c\n\n'));
              sseStarted();
              caller.signal.addEventListener('abort', () => {
                try {
                  controller.error(new Error('revoked'));
                } catch {
                  // already closed
                }
              });
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      });
      const unsubB = netB.publish('folio', { node: 'B' }, async (req) => {
        return Response.json({ servedBy: 'B', payload: await req.text() });
      });
      await Promise.all([netB.flushPublications(), netC.flushPublications()]);

      const offersA = await netA.syncService('folio');
      const offerC = offersA.find((o) => o.instanceId === netC.self.instanceId)!;
      const offerB = offersA.find((o) => o.instanceId === netB.self.instanceId)!;
      expect(offerC).toBeDefined();
      expect(offerB).toBeDefined();

      // Open live SSE stream A -> C
      const sseRes = await netA.request([offerC], new Request('http://swarm.local/watch'));
      const reader = sseRes.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe('data: live-c\n\n');
      await sseReady;

      // Subscribe on C for proactive identity revocation without calling status()
      const cRevoked = new Promise<string>((resolve) => {
        svcC.onIdentityChange((ev) => {
          if (ev.identity === null) resolve(ev.reason);
        });
      });

      // Revoke C from A -> MUST kill live SSE stream AND trigger C's onIdentityChange(null, 'revoked')!
      const epoch = (await svcA.status()).membershipEpoch!;
      await svcA.account.revoke({
        requestId: 's06-kill-c',
        targetDeviceId: netC.self.deviceId,
        expectedEpoch: epoch,
      });

      await expect(reader.read()).rejects.toThrow();
      const revokedReason = await Promise.race([
        cRevoked,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('C revocation callback timed out')), 2000)),
      ]);
      expect(revokedReason).toBe('revoked');
      expect(svcC.getNetwork()).toBeNull();

      // Now shut down the real coordinator server completely!
      await server.close();
      serverClosed = true;

      // With allowOfflineDirect=true and unexpired grant, status() MUST preserve activeNetwork
      // and cached direct TCP A -> B MUST still succeed!
      const offlineStatus = await svcA.status();
      expect(offlineStatus.connected).toBe(true);
      expect(offlineStatus.reason).toBe('offline_direct');
      expect(svcA.getNetwork()).not.toBeNull();

      const directDuringOutage = await netA.request(
        [offerB],
        new Request('http://swarm.local/offline-direct', { method: 'POST', body: 'still-works-direct' }),
      );
      expect(directDuringOutage.status).toBe(200);
      expect(await directDuringOutage.json()).toEqual({ servedBy: 'B', payload: 'still-works-direct' });

      unsubB();
      unsubC();
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcC.close()]);
      if (!serverClosed) await server.close();
    }
  });

  it('enforces setRelayTransit(false) against real Tandem encrypted relay (service-v1) mid-stream and on new connections without disrupting direct TCP', async () => {
    const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
      TandemDirectoryServer: {
        start(opts: { host: string; port: number; nativeLibPath?: string; allowSelfRegistration?: boolean }): Promise<{
          directoryUrl: string;
          relayUrl: string;
          issuerId: string;
          close(): Promise<void>;
        }>;
      };
    };

    const server = await sdkMod.TandemDirectoryServer.start({
      host: '127.0.0.1',
      port: 0,
      nativeLibPath: REAL_NATIVE_LIB,
      allowSelfRegistration: true,
    });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const makeSvc = (dataDir: string, deviceName: string, enableDirectListen: boolean) =>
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
          enableDirectListen,
        },
        policy: { preloadServices: ['folio'] },
      });

    const svcA = makeSvc(dirA, 'RealRelay-A', true);
    const svcB = makeSvc(dirB, 'RealRelay-B-Direct', true);
    const svcC = makeSvc(dirC, 'RealRelay-C-RelayOnly', false);

    try {
      const regA = await svcA.account.register({ requestId: 'real-rt-reg', accountId: 'real-rt-acct' });
      for (const [target, reqId] of [
        [svcB, 'real-rt-b'],
        [svcC, 'real-rt-c'],
      ] as const) {
        await target.account.signIn({ requestId: reqId, accountId: 'real-rt-acct', networkId: regA.networkId });
        const st = await svcA.status();
        await svcA.account.approve({ requestId: `app-${reqId}`, joinRequestId: reqId, expectedEpoch: st.membershipEpoch! });
        await target.account.claimDecision({ joinRequestId: reqId });
      }

      const netA = svcA.requireNetwork();
      const netB = svcB.requireNetwork();
      const netC = svcC.requireNetwork();

      let cSseStarted!: () => void;
      const cSseReady = new Promise<void>((r) => {
        cSseStarted = r;
      });
      let cCalls = 0;

      const unsubB = netB.publish('folio', { kind: 'direct' }, async () => Response.json({ via: 'direct-B' }));
      const unsubC = netC.publish('folio', { kind: 'relay-only' }, async (req, caller) => {
        cCalls += 1;
        if (new URL(req.url).pathname === '/sse') {
          const enc = new TextEncoder();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(enc.encode('data: real-relay-live\n\n'));
                cSseStarted();
                caller.signal.addEventListener('abort', () => {
                  try {
                    controller.error(new Error('relay_disabled'));
                  } catch {
                    // closed
                  }
                });
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return Response.json({ via: 'relay-C' });
      });
      await Promise.all([netB.flushPublications(), netC.flushPublications()]);

      const offers = await netA.syncService('folio');
      const offerB = offers.find((o) => o.instanceId === netB.self.instanceId)!;
      const offerC = offers.find((o) => o.instanceId === netC.self.instanceId)!;

      // 1) Open live SSE stream A -> C over real encrypted service-v1 relay
      const sseRes = await netA.request([offerC], new Request('http://swarm.local/sse'));
      const reader = sseRes.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: real-relay-live\n\n');
      await cSseReady;

      // 2) Flip setRelayTransit(false) on A -> in-flight real relay SSE MUST abort immediately!
      await svcA.setRelayTransit(false);
      await expect(reader.read()).rejects.toThrow();

      // 3) New request to relay-only C MUST fail closed (unavailable), while direct TCP to B STILL succeeds!
      await expect(netA.request([offerC], new Request('http://swarm.local/fail'))).rejects.toThrow();
      const directRes = await netA.request([offerB], new Request('http://swarm.local/direct'));
      expect(await directRes.json()).toEqual({ via: 'direct-B' });

      // 4) Re-enable on A, disable on C -> C rejects incoming relay connection BEFORE calling handler!
      await svcA.setRelayTransit(true);
      await svcC.setRelayTransit(false);
      const cCallsBefore = cCalls;
      await expect(netA.request([offerC], new Request('http://swarm.local/target-blocked'))).rejects.toThrow();
      expect(cCalls).toBe(cCallsBefore);

      // 5) Re-enable on C -> real relay succeeds again even using the ORIGINAL offerC (revision unchanged in business metadata)!
      await svcC.setRelayTransit(true);
      await netA.syncService('folio');
      const okRelay = await netA.request([offerC], new Request('http://swarm.local/ok'));
      expect(await okRelay.json()).toEqual({ via: 'relay-C' });

      unsubB();
      unsubC();
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcC.close()]);
      await server.close();
    }
  });

  it('auto-recovers original login state when real TandemDirectoryServer goes offline and restarts on the same port & dataDir (both runtime outage after status() and offline boot)', async () => {
    const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
      TandemDirectoryServer: {
        start(opts: { host: string; port: number; dataDir?: string; nativeLibPath?: string; allowSelfRegistration?: boolean }): Promise<{
          directoryUrl: string;
          relayUrl: string;
          issuerId: string;
          close(): Promise<void>;
        }>;
      };
    };

    const serverDir = await makeTempDir();
    let server = await sdkMod.TandemDirectoryServer.start({
      host: '127.0.0.1',
      port: 0,
      dataDir: serverDir,
      nativeLibPath: REAL_NATIVE_LIB,
      allowSelfRegistration: true,
    });
    const boundPort = Number(new URL(server.directoryUrl).port);
    const { directoryUrl, relayUrl, issuerId } = server;

    const dirA = await makeTempDir();
    const dirB = await makeTempDir();

    const makeSvc = (dataDir: string, deviceName: string) =>
      createNetworkService({
        dataDir,
        appId: 'yuri',
        deviceName,
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: {
          directoryUrl,
          relayUrl,
          issuerId,
          enableDirectListen: true,
        },
        policy: {
          allowOfflineDirect: false,
          reconnectIntervalMs: 60,
          preloadServices: ['folio'],
        },
      });

    const svcA = makeSvc(dirA, 'DirRestart-A');
    const svcB = makeSvc(dirB, 'DirRestart-B');
    let svcBRestarted: ReturnType<typeof makeSvc> | null = null;
    let serverOpen = true;

    try {
      const regA = await svcA.account.register({ requestId: 'dir-restart-reg', accountId: 'dir-restart-acct' });
      await svcB.account.signIn({ requestId: 'dir-restart-b', accountId: 'dir-restart-acct', networkId: regA.networkId });
      await svcA.account.approve({
        requestId: 'dir-restart-app-b',
        joinRequestId: 'dir-restart-b',
        expectedEpoch: (await svcA.status()).membershipEpoch!,
      });
      await svcB.account.claimDecision({ joinRequestId: 'dir-restart-b' });

      const aDeviceId = svcA.requireNetwork().self.deviceId;
      const bDeviceId = svcB.requireNetwork().self.deviceId;

      // Close B so we can also test B booting while directory server is offline
      await svcB.close();

      // 1) Shut down real TandemDirectoryServer completely!
      await server.close();
      serverOpen = false;

      // 2) Calling status() on A during outage MUST NOT permanently sign A out or wipe keystore!
      const stDuringOutage = await svcA.status();
      expect(stDuringOutage.connected).toBe(false);
      expect(stDuringOutage.reason).toBe('directory_offline');

      // 3) Start B while directory server is completely offline
      svcBRestarted = makeSvc(dirB, 'DirRestart-B');
      const bBootRestored = new Promise<void>((resolve) => {
        svcBRestarted!.onIdentityChange((ev) => {
          if (ev.identity && ev.reason === 'restored') resolve();
        });
      });
      await svcBRestarted.ready();
      expect(svcBRestarted.getNetwork()).toBeNull();
      expect((await svcBRestarted.status()).reason).toBe('directory_offline');

      // Prepare A recovery listener
      const aRuntimeRestored = new Promise<void>((resolve) => {
        svcA.onIdentityChange((ev) => {
          if (ev.identity && ev.reason === 'restored') resolve();
        });
      });

      // 4) Restart real TandemDirectoryServer on the SAME port & dataDir!
      server = await sdkMod.TandemDirectoryServer.start({
        host: '127.0.0.1',
        port: boundPort,
        dataDir: serverDir,
        nativeLibPath: REAL_NATIVE_LIB,
        allowSelfRegistration: true,
      });
      serverOpen = true;
      expect(server.issuerId).toBe(issuerId);

      // 5) BOTH A (runtime outage after status()) and B (offline startup) MUST automatically recover!
      await Promise.race([
        Promise.all([aRuntimeRestored, bBootRestored]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for real directory reconnect recovery')), 4000)),
      ]);

      expect(svcA.getNetwork()?.self.deviceId).toBe(aDeviceId);
      expect(svcBRestarted.getNetwork()?.self.deviceId).toBe(bDeviceId);
      expect((await svcA.status()).connected).toBe(true);
      expect((await svcBRestarted.status()).connected).toBe(true);

      // 6) Verify real cross-node call works on recovered networks!
      const netA = svcA.requireNetwork();
      const netB = svcBRestarted.requireNetwork();
      const unsubB = netB.publish('folio', { afterRestart: true }, async () => Response.json({ recovered: true }));
      await netB.flushPublications();
      const offers = await netA.syncService('folio');
      const offerB = offers.find((o) => o.instanceId === netB.self.instanceId)!;
      expect(offerB).toBeDefined();
      const res = await netA.request([offerB], new Request('http://swarm.local/check'));
      expect(await res.json()).toEqual({ recovered: true });
      unsubB();
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcBRestarted?.close()]);
      if (serverOpen) await server.close();
    }
  });

  it('YP-cross F1/F2/F3 on real Tandem Blood SDK: authoritative onRoute (local/direct/relay), direct-over-relay preference, and clean mid-stream SSE ERR sequence', async () => {
    const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
      TandemDirectoryServer: {
        start(opts: { host: string; port: number; nativeLibPath?: string; allowSelfRegistration?: boolean }): Promise<{
          directoryUrl: string;
          relayUrl: string;
          issuerId: string;
          close(): Promise<void>;
        }>;
      };
    };

    const server = await sdkMod.TandemDirectoryServer.start({
      host: '127.0.0.1',
      port: 0,
      nativeLibPath: REAL_NATIVE_LIB,
      allowSelfRegistration: true,
    });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const makeSvc = (dataDir: string, deviceName: string, enableDirectListen: boolean) =>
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
          enableDirectListen,
        },
        policy: { preloadServices: ['provider'] },
      });

    const svcA = makeSvc(dirA, 'F123-A-Direct', true);
    const svcB = makeSvc(dirB, 'F123-B-Caller', true);
    const svcC = makeSvc(dirC, 'F123-C-RelayOnly', false);

    try {
      const reg = await svcA.account.register({ requestId: 'f123-real-reg', accountId: 'f123-real-acct' });
      for (const [target, reqId] of [
        [svcB, 'f123-real-b'],
        [svcC, 'f123-real-c'],
      ] as const) {
        await target.account.signIn({ requestId: reqId, accountId: 'f123-real-acct', networkId: reg.networkId });
        const st = await svcA.status();
        await svcA.account.approve({ requestId: `app-${reqId}`, joinRequestId: reqId, expectedEpoch: st.membershipEpoch! });
        await target.account.claimDecision({ joinRequestId: reqId });
      }

      const netA = svcA.requireNetwork();
      const netB = svcB.requireNetwork();
      const netC = svcC.requireNetwork();

      const events: string[] = [];
      const unsubA = netA.publish('provider', { node: 'A' }, async () => {
        events.push('handler:A');
        return Response.json({ node: 'A' }, { headers: { 'x-yuri-provider-transport': 'relay' } });
      });
      const unsubB = netB.publish('provider', { node: 'B' }, async () => {
        events.push('handler:B');
        return Response.json({ node: 'B' }, { headers: { 'x-yuri-provider-transport': 'relay' } });
      });
      const unsubC = netC.publish('provider', { node: 'C' }, async (req) => {
        if (new URL(req.url).pathname === '/sse-drop') {
          const enc = new TextEncoder();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(enc.encode('data: part1:C:\n\n'));
                setTimeout(() => controller.error(new Error('real_upstream_sse_cut')), 20);
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        events.push('handler:C');
        return Response.json({ node: 'C' }, { headers: { 'x-yuri-provider-transport': 'direct' } });
      });
      await Promise.all([netA.flushPublications(), netB.flushPublications(), netC.flushPublications()]);

      const offers = await netB.syncService('provider');
      const offerA = offers.find((o) => o.instanceId === netA.self.instanceId)!;
      const offerB = offers.find((o) => o.instanceId === netB.self.instanceId)!;
      const offerC = offers.find((o) => o.instanceId === netC.self.instanceId)!;

      // F1: local
      events.length = 0;
      const tLocal: string[] = [];
      const rLocal = await netB.request([offerB], new Request('http://swarm.local/ping'), (t) => {
        tLocal.push(t);
        events.push(`onRoute:${t}`);
      });
      expect(await rLocal.json()).toEqual({ node: 'B' });
      expect(tLocal).toEqual(['local']);
      expect(events).toEqual(['onRoute:local', 'handler:B']);

      // F1: relay-only C reports 'relay' despite forged 'direct' response header
      events.length = 0;
      const tRelay: string[] = [];
      const rRelay = await netB.request([offerC], new Request('http://swarm.local/ping'), (t) => {
        tRelay.push(t);
        events.push(`onRoute:${t}`);
      });
      expect(await rRelay.json()).toEqual({ node: 'C' });
      expect(tRelay).toEqual(['relay']);
      expect(events).toEqual(['onRoute:relay', 'handler:C']);

      // F2: with both A (direct TCP) and C (relay-only, even right after C succeeded!), B MUST pick direct A!
      events.length = 0;
      const tDirect: string[] = [];
      const rDirect = await netB.request([offerC, offerA], new Request('http://swarm.local/ping'), (t) => {
        tDirect.push(t);
        events.push(`onRoute:${t}`);
      });
      expect(await rDirect.json()).toEqual({ node: 'A' });
      expect(tDirect).toEqual(['direct']);
      expect(events).toEqual(['onRoute:direct', 'handler:A']);

      // F3: real encrypted relay SSE mid-stream error preserves frame sequence (no Out-of-order frame sequence!)
      const sseRes = await netB.request([offerC], new Request('http://swarm.local/sse-drop'));
      const reader = sseRes.body!.getReader();
      const chunk1 = await reader.read();
      expect(new TextDecoder().decode(chunk1.value)).toBe('data: part1:C:\n\n');
      let caughtMsg = '';
      try {
        await reader.read();
        expect.unreachable('expected mid-stream SSE error');
      } catch (err) {
        caughtMsg = err instanceof Error ? err.message : String(err);
      }
      expect(caughtMsg).not.toContain('Out-of-order frame sequence');
      expect(caughtMsg).toContain('real_upstream_sse_cut');

      unsubA();
      unsubB();
      unsubC();
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcC.close()]);
      await server.close();
    }
  });

  it('supports login ticket issuance, strict issuer/no-switch guards, pending-only redemption, approve/reject, replay block, and server-clock expiry on real Tandem SDK', async () => {
    const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
      TandemDirectoryServer: {
        start(opts: {
          host: string;
          port: number;
          nativeLibPath?: string;
          allowSelfRegistration?: boolean;
          now?: () => number;
        }): Promise<{
          directoryUrl: string;
          relayUrl: string;
          issuerId: string;
          close(): Promise<void>;
        }>;
      };
    };

    let serverNow = Date.now();
    const server = await sdkMod.TandemDirectoryServer.start({
      host: '127.0.0.1',
      port: 0,
      nativeLibPath: REAL_NATIVE_LIB,
      allowSelfRegistration: true,
      now: () => serverNow,
    });

    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();
    const dirD = await makeTempDir();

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

    const svcA = makeSvc(dirA, 'TicketReal-A');
    const svcB = makeSvc(dirB, 'TicketReal-B');
    const svcC = makeSvc(dirC, 'TicketReal-C');
    const svcD = makeSvc(dirD, 'TicketReal-D');

    try {
      const regA = await svcA.account.register({ requestId: 'real-lt-reg', accountId: 'real-lt-acct' });

      // Issue ticket 1
      const t1 = await svcA.account.createLoginTicket();
      expect(t1.ticket).toMatch(/^[0-9a-f]{64}$/);
      expect(t1.issuerId).toBe(server.issuerId);
      expect(t1.expiresAt).toBeGreaterThan(serverNow);

      // Wrong issuerId and already signed-in checks fail BEFORE touching SDK (ticket 1 remains valid!)
      const wrongIssuer = server.issuerId === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64);
      const mismatchRes = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: t1.ticket, issuerId: wrongIssuer }),
        }),
      );
      expect(mismatchRes.status).toBe(403);
      expect(await mismatchRes.json()).toMatchObject({ code: 'issuer_mismatch' });

      const alreadyRes = await svcA.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: t1.ticket, issuerId: t1.issuerId }),
        }),
      );
      expect(alreadyRes.status).toBe(409);
      expect(await alreadyRes.json()).toMatchObject({ code: 'already_signed_in' });

      // B redeems ticket 1 -> pending only, zero resources
      const redeemedB = await svcB.account.redeemLoginTicket({
        ticket: t1.ticket,
        issuerId: t1.issuerId,
        displayName: 'TicketReal-B',
      });
      expect(redeemedB.state).toBe('pending');
      expect(redeemedB.accountId).toBe('real-lt-acct');
      expect(redeemedB.networkId).toBe(regA.networkId);
      expect(svcB.getNetwork()).toBeNull();

      // Replay of ticket 1 on C fails
      const replayRes = await svcC.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: t1.ticket, issuerId: t1.issuerId }),
        }),
      );
      expect(replayRes.status).toBe(403);
      expect(await replayRes.text()).not.toContain(t1.ticket);

      // A approves B -> B claims -> active
      await svcA.account.approve({
        requestId: 'real-lt-app-b',
        joinRequestId: redeemedB.joinRequest!.requestId,
        expectedEpoch: (await svcA.status()).membershipEpoch!,
      });
      const claimedB = await svcB.account.claimDecision({ joinRequestId: redeemedB.joinRequest!.requestId });
      expect(claimedB.state).toBe('active');
      expect(svcB.getNetwork()?.self.accountId).toBe('real-lt-acct');

      // Issue ticket 2 -> C redeems -> A rejects -> C stays disconnected
      const t2 = await svcA.account.createLoginTicket();
      const redeemedC = await svcC.account.redeemLoginTicket({
        ticket: t2.ticket,
        issuerId: t2.issuerId,
        displayName: 'TicketReal-C',
      });
      expect(redeemedC.state).toBe('pending');
      await svcA.account.reject({
        requestId: 'real-lt-rej-c',
        joinRequestId: redeemedC.joinRequest!.requestId,
        expectedEpoch: (await svcA.status()).membershipEpoch!,
      });
      const claimedC = await svcC.account.claimDecision({ joinRequestId: redeemedC.joinRequest!.requestId });
      expect(claimedC.state).toBe('rejected');
      expect(svcC.getNetwork()).toBeNull();

      // Issue ticket 3 -> advance both server and client clock past expiry -> D gets HTTP 410 ticket_expired
      const t3 = await svcA.account.createLoginTicket();
      serverNow = t3.expiresAt + 1_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => serverNow);
      try {
        const expiredRes = await svcD.handleHttp(
          new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ticket: t3.ticket, issuerId: t3.issuerId }),
          }),
        );
        expect(expiredRes.status).toBe(410);
        const expiredBody = await expiredRes.text();
        expect(JSON.parse(expiredBody)).toMatchObject({ code: 'ticket_expired' });
        expect(expiredBody).not.toContain(t3.ticket);
        expect(svcD.getNetwork()).toBeNull();
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcC.close(), svcD.close()]);
      await server.close();
    }
  });

  it('persists pending join across real Tandem SDK restart, auto-claims on approval, cleans up on rejection, and supports local cancelJoin without signing out enrolled devices', async () => {
    const sdkMod = (await import(/* @vite-ignore */ pathToFileURL(REAL_SDK_PATH!).href)) as {
      TandemDirectoryServer: {
        start(opts: { host: string; port: number; nativeLibPath?: string; allowSelfRegistration?: boolean }): Promise<{
          directoryUrl: string;
          issuerId: string;
          close(): Promise<void>;
        }>;
      };
    };
    const server = await sdkMod.TandemDirectoryServer.start({
      host: '127.0.0.1',
      port: 0,
      nativeLibPath: REAL_NATIVE_LIB,
      allowSelfRegistration: true,
    });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const makeSvc = (dataDir: string, deviceName: string) =>
      createNetworkService({
        dataDir,
        appId: 'yuri',
        deviceName,
        sdkModulePath: REAL_SDK_PATH,
        nativeLibraryPath: REAL_NATIVE_LIB,
        profile: { directoryUrl: server.directoryUrl, issuerId: server.issuerId },
        policy: { preloadServices: [], pendingClaimIntervalMs: 40 },
      });

    const svcA = makeSvc(dirA, 'Real-Approver-A');
    let svcB = makeSvc(dirB, 'Real-Restart-B');
    let svcC = makeSvc(dirC, 'Real-Cancel-C');

    const waitUntil = async (fn: () => Promise<boolean> | boolean, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('Timed out waiting for real Tandem SDK auto-claim');
    };

    try {
      const regA = await svcA.account.register({ requestId: 'real-pj-reg-a', accountId: 'alice-pending-real' });
      expect(regA.state).toBe('active');

      // 1) B redeems login ticket -> restarts -> A approves -> B auto-claims on restart without manual claimDecision!
      const t1 = await svcA.account.createLoginTicket();
      const redB = await svcB.account.redeemLoginTicket({
        ticket: t1.ticket,
        issuerId: t1.issuerId,
        displayName: 'Real-Restart-B',
      });
      const reqB = redB.joinRequest!.requestId;
      expect((await svcB.status()).pendingJoinRequestId).toBe(reqB);
      expect(svcB.getNetwork()).toBeNull();

      await svcB.close();
      await svcA.account.approve({
        requestId: 'real-pj-app-b',
        joinRequestId: reqB,
        expectedEpoch: (await svcA.status()).membershipEpoch!,
      });

      svcB = makeSvc(dirB, 'Real-Restart-B');
      await svcB.ready();
      await waitUntil(() => svcB.getNetwork() !== null);

      const statusB = await svcB.status();
      expect(statusB.connected).toBe(true);
      expect(statusB.accountState).toBe('active');
      expect(statusB.pendingJoinRequestId).toBeUndefined();
      expect(statusB.self?.accountId).toBe('alice-pending-real');

      // Idempotent claimDecision on already-activated ID
      const idempotent = await svcB.account.claimDecision({ joinRequestId: reqB });
      expect(idempotent.state).toBe('active');

      // Active device MUST refuse cancelJoin with 409 already_signed_in and stay connected
      const cancelActive = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/cancelJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ joinRequestId: reqB }),
        }),
      );
      expect(cancelActive.status).toBe(409);
      expect((await svcB.status()).connected).toBe(true);

      // 2) C redeems login ticket -> cancels locally -> returns to signed_out -> restarts -> redeems fresh ticket -> auto-claims!
      const t2 = await svcA.account.createLoginTicket();
      const redC1 = await svcC.account.redeemLoginTicket({
        ticket: t2.ticket,
        issuerId: t2.issuerId,
        displayName: 'Real-Cancel-C',
      });
      const reqC1 = redC1.joinRequest!.requestId;
      expect((await svcC.status()).pendingJoinRequestId).toBe(reqC1);

      const cancelC = await svcC.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/cancelJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ joinRequestId: reqC1 }),
        }),
      );
      expect(cancelC.status).toBe(200);
      expect(await cancelC.json()).toEqual({
        cancelled: true,
        scope: 'local',
        joinRequestId: reqC1,
        state: 'signed_out',
      });
      expect(await svcC.status()).toMatchObject({
        available: true,
        connected: false,
        accountState: 'signed_out',
        reason: 'not_signed_in',
      });

      await svcC.close();
      svcC = makeSvc(dirC, 'Real-Cancel-C');
      expect((await svcC.status()).pendingJoinRequestId).toBeUndefined();
      expect((await svcC.status()).accountState).toBe('signed_out');

      // Re-login after local cancel succeeds and auto-claims on approval
      const t3 = await svcA.account.createLoginTicket();
      const redC2 = await svcC.account.redeemLoginTicket({
        ticket: t3.ticket,
        issuerId: t3.issuerId,
        displayName: 'Real-Cancel-C',
      });
      const reqC2 = redC2.joinRequest!.requestId;
      await svcA.account.approve({
        requestId: 'real-pj-app-c2',
        joinRequestId: reqC2,
        expectedEpoch: (await svcA.status()).membershipEpoch!,
      });
      await waitUntil(() => svcC.getNetwork() !== null);
      expect((await svcC.status()).connected).toBe(true);
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcC.close()]);
      await server.close();
    }
  });
});
