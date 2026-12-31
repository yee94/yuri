import crypto from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createNetworkService,
  type TandemJoinDecision,
  type TandemJoinRequest,
  type TandemKeyStore,
  type TandemMembership,
  type TandemNetworkHandle,
  type TandemPrincipal,
  type TandemSdkDriver,
} from './index.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-pending-join-'));
  tempDirs.push(dir);
  return dir;
}

async function listAllFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listAllFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createPendingJoinHarness(opts: {
  issuerId?: string;
  beforeClaim?: (joinRequestId: string, instanceId: string) => Promise<void> | void;
  requireAccountIdOnClaim?: boolean;
} = {}) {
  const issuerId = opts.issuerId ?? 'c'.repeat(64);
  let epoch = 1;
  let signOutCalls = 0;
  let claimCalls = 0;
  const claimCallsById = new Map<string, number>();

  interface NodeState {
    appId: string;
    instanceId: string;
    deviceId: string;
    displayName: string;
    keyStore: TandemKeyStore;
    accountId: string;
    networkId: string;
    appGrant: string;
    membership: TandemMembership | null;
  }

  interface TicketRecord {
    ticket: string;
    accountId: string;
    networkId: string;
    expiresAt: number;
    used: boolean;
  }

  const nodes = new Map<string, NodeState>();
  const tickets = new Map<string, TicketRecord>();
  const pendingJoinRequests = new Map<string, { req: TandemJoinRequest; node: NodeState; accountId: string }>();
  const decisions = new Map<
    string,
    { accountId: string; decision: TandemJoinDecision; membership?: TandemMembership; grant?: string }
  >();

  function makeErr(code: string, message: string, extra?: Record<string, unknown>): Error {
    return Object.assign(new Error(message), { code, ...extra });
  }

  const driver: TandemSdkDriver = {
    info: {
      abiMajor: 1,
      abiMinor: 0,
      capabilities: ['account', 'services', 'stream', 'observe', 'offlineDirect'],
      vpnRequired: false,
    },
    async open(appId, profile, keyStore): Promise<TandemNetworkHandle> {
      const deviceId = `dev_${profile.instanceId.slice(-8)}`;
      let restoredAccountId = '';
      let restoredNetworkId = '';
      let restoredGrant = '';
      const rawSess = await keyStore.get(`tandem:session:${appId}:${profile.issuerId}:${profile.instanceId}`);
      if (rawSess) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(rawSess)) as {
            accountId?: string;
            networkId?: string;
            appGrant?: string;
          };
          restoredAccountId = parsed.accountId ?? '';
          restoredNetworkId = parsed.networkId ?? '';
          restoredGrant = parsed.appGrant ?? '';
        } catch {
          // ignore
        }
      }

      const prevNode = nodes.get(profile.instanceId);
      const restoredMembership: TandemMembership | null =
        restoredAccountId && restoredNetworkId && restoredGrant
          ? {
              principal: {
                issuerId: profile.issuerId || issuerId,
                accountId: restoredAccountId,
                networkId: restoredNetworkId,
                appId,
                deviceId,
                instanceId: profile.instanceId,
              },
              membershipEpoch: prevNode?.membership?.membershipEpoch ?? epoch,
              allowedServices: ['*'],
              issuedAt: Date.now(),
              expiresAt: Date.now() + 3_600_000,
            }
          : null;

      const node: NodeState = {
        appId,
        instanceId: profile.instanceId,
        deviceId,
        displayName: profile.displayName ?? deviceId,
        keyStore,
        accountId: restoredAccountId,
        networkId: restoredNetworkId,
        appGrant: restoredGrant,
        membership: restoredMembership,
      };
      nodes.set(profile.instanceId, node);

      async function persistSession() {
        const key = `tandem:session:${appId}:${profile.issuerId}:${profile.instanceId}`;
        if (!node.accountId || !node.appGrant) {
          await keyStore.delete(key);
          return;
        }
        await keyStore.set(
          key,
          new TextEncoder().encode(
            JSON.stringify({
              accountId: node.accountId,
              networkId: node.networkId,
              appGrant: node.appGrant,
            }),
          ),
        );
      }

      return {
        get currentAppGrant() {
          return node.appGrant;
        },
        account: {
          async register(params) {
            const networkId = `net_${params.accountId}`;
            const principal: TandemPrincipal = {
              issuerId: profile.issuerId || issuerId,
              accountId: params.accountId,
              networkId,
              appId,
              deviceId: node.deviceId,
              instanceId: node.instanceId,
            };
            const membership: TandemMembership = {
              principal,
              membershipEpoch: epoch,
              allowedServices: ['*'],
              issuedAt: Date.now(),
              expiresAt: Date.now() + 3_600_000,
            };
            const grant = `grant_${node.instanceId}_${params.accountId}_${epoch}`;
            node.accountId = params.accountId;
            node.networkId = networkId;
            node.appGrant = grant;
            node.membership = membership;
            await persistSession();
            await keyStore.set('tandem.session.grant', new TextEncoder().encode(grant));
            return {
              membership,
              networkId,
              accountRecoveryKey: `rec_${params.accountId}_${crypto.randomBytes(8).toString('hex')}`,
              appInstanceGrant: grant,
            };
          },

          async signIn(params) {
            node.accountId = params.accountId;
            node.networkId = params.networkId;
            const joinRequest: TandemJoinRequest = {
              requestId: params.requestId,
              appId,
              networkId: params.networkId,
              deviceIdentity: node.deviceId,
              displayName: params.displayName ?? node.displayName,
              expiresAt: Date.now() + 60_000,
            };
            pendingJoinRequests.set(params.requestId, { req: joinRequest, node, accountId: params.accountId });
            return { state: 'pending', joinRequest };
          },

          async createLoginTicket() {
            if (!node.membership) throw makeErr('denied', 'Active membership required');
            const ticket = crypto.randomBytes(32).toString('hex');
            const expiresAt = Date.now() + 60_000;
            tickets.set(ticket, {
              ticket,
              accountId: node.membership.principal.accountId,
              networkId: node.membership.principal.networkId,
              expiresAt,
              used: false,
            });
            return { ticket, expiresAt };
          },

          async redeemLoginTicket(params) {
            const record = tickets.get(params.ticket);
            if (!record || record.used) throw makeErr('denied', 'Invalid login ticket');
            record.used = true;
            node.accountId = record.accountId;
            node.networkId = record.networkId;
            const joinRequest: TandemJoinRequest = {
              requestId: params.requestId,
              appId,
              networkId: record.networkId,
              deviceIdentity: node.deviceId,
              displayName: params.displayName ?? node.displayName,
              expiresAt: Date.now() + 60_000,
            };
            pendingJoinRequests.set(params.requestId, { req: joinRequest, node, accountId: record.accountId });
            return {
              state: 'pending',
              accountId: record.accountId,
              networkId: record.networkId,
              joinRequest,
            };
          },

          async listPending() {
            return [...pendingJoinRequests.values()].map((p) => p.req);
          },

          async approve(params) {
            if (!node.membership) throw makeErr('denied', 'Not signed in');
            if (params.expectedEpoch !== epoch) {
              throw makeErr('stale_membership', 'Epoch mismatch', { latestEpoch: epoch });
            }
            const pending = pendingJoinRequests.get(params.joinRequestId);
            if (!pending) throw makeErr('invalid_argument', 'Unknown joinRequestId');
            epoch += 1;
            const principal: TandemPrincipal = {
              issuerId: node.membership.principal.issuerId,
              accountId: pending.accountId,
              networkId: pending.req.networkId,
              appId: pending.req.appId,
              deviceId: pending.node.deviceId,
              instanceId: pending.node.instanceId,
            };
            const membership: TandemMembership = {
              principal,
              membershipEpoch: epoch,
              allowedServices: params.allowedServices ?? ['*'],
              issuedAt: Date.now(),
              expiresAt: Date.now() + 3_600_000,
            };
            const grant = `grant_${pending.node.instanceId}_${epoch}`;
            const decision: TandemJoinDecision = {
              requestId: params.joinRequestId,
              decision: 'approved',
              approver: node.membership.principal,
              membershipEpoch: epoch,
              sealedGrant: `sealed_${grant}`,
            };
            pendingJoinRequests.delete(params.joinRequestId);
            decisions.set(params.joinRequestId, { accountId: pending.accountId, decision, membership, grant });
            node.membership = { ...node.membership, membershipEpoch: epoch };
            return decision;
          },

          async reject(params) {
            if (!node.membership) throw makeErr('denied', 'Not signed in');
            const pending = pendingJoinRequests.get(params.joinRequestId);
            pendingJoinRequests.delete(params.joinRequestId);
            const decision: TandemJoinDecision = {
              requestId: params.joinRequestId,
              decision: 'rejected',
              approver: node.membership.principal,
              membershipEpoch: epoch,
            };
            decisions.set(params.joinRequestId, { accountId: pending?.accountId ?? node.accountId, decision });
            return decision;
          },

          async claimDecision(joinRequestId) {
            claimCalls += 1;
            claimCallsById.set(joinRequestId, (claimCallsById.get(joinRequestId) ?? 0) + 1);
            await opts.beforeClaim?.(joinRequestId, node.instanceId);
            if (opts.requireAccountIdOnClaim !== false && !node.accountId) {
              throw makeErr('not_found', 'claimDecision failed: not_found');
            }
            const found = decisions.get(joinRequestId);
            if (!found) {
              const pending = pendingJoinRequests.get(joinRequestId);
              if (!pending) throw makeErr('not_found', 'claimDecision failed: not_found');
              if (opts.requireAccountIdOnClaim !== false && pending.accountId !== node.accountId) {
                throw makeErr('not_found', 'claimDecision failed: not_found');
              }
              return { state: 'pending' };
            }
            if (opts.requireAccountIdOnClaim !== false && found.accountId !== node.accountId) {
              throw makeErr('not_found', 'claimDecision failed: not_found');
            }
            if (found.decision.decision === 'rejected') {
              return { state: 'rejected', decision: found.decision };
            }
            if (found.decision.decision === 'expired') {
              return { state: 'expired', decision: found.decision };
            }
            if (found.membership && found.grant) {
              node.membership = found.membership;
              node.accountId = found.membership.principal.accountId;
              node.networkId = found.membership.principal.networkId;
              node.appGrant = found.grant;
              await persistSession();
              await keyStore.set('tandem.session.grant', new TextEncoder().encode(found.grant));
              return {
                state: 'active',
                membership: found.membership,
                decision: found.decision,
                appInstanceGrant: found.grant,
              };
            }
            return { state: 'expired', decision: found.decision };
          },

          async revoke() {
            throw makeErr('unsupported', 'unused');
          },

          async recover() {
            throw makeErr('unsupported', 'unused');
          },

          async signOut() {
            signOutCalls += 1;
            node.membership = null;
            node.accountId = '';
            node.networkId = '';
            node.appGrant = '';
            await persistSession();
            await keyStore.delete('tandem.session.grant');
          },

          async status() {
            if (!node.accountId) {
              return { available: true, connected: false, membershipEpoch: 0, devices: [], pendingCount: 0, reason: 'signed_out' };
            }
            const active = Boolean(node.membership && node.appGrant);
            const devices = active
              ? [...nodes.values()]
                  .filter((n) => n.membership && n.appGrant && n.accountId === node.accountId)
                  .map((n) => ({ deviceId: n.deviceId, name: n.displayName, online: true, services: [] }))
              : [];
            return {
              available: true,
              connected: active,
              self: active ? node.membership!.principal : undefined,
              membershipEpoch: epoch,
              devices,
              pendingCount: pendingJoinRequests.size,
              reason: active ? undefined : 'pending',
            };
          },
        },
        async join(networkId) {
          if (!node.membership) throw makeErr('denied', 'Not signed in');
          if (node.membership.principal.networkId !== networkId) throw makeErr('denied', 'Wrong network');
          return node.membership;
        },
        async publish() {
          return { async update() {}, async renew() {}, async withdraw() {} };
        },
        watch() {
          return { subscribe: () => () => {}, close() {} };
        },
        select() {
          return [];
        },
        async open() {
          throw makeErr('unsupported', 'unused');
        },
        observe() {
          return { subscribe: () => () => {}, close() {} };
        },
        async close() {},
      };
    },
  };

  return {
    issuerId,
    driver,
    getSignOutCalls: () => signOutCalls,
    getClaimCalls: () => claimCalls,
    getClaimCallsFor: (id: string) => claimCallsById.get(id) ?? 0,
    expireRequest(joinRequestId: string) {
      const pending = pendingJoinRequests.get(joinRequestId);
      pendingJoinRequests.delete(joinRequestId);
      decisions.set(joinRequestId, {
        accountId: pending?.accountId ?? '',
        decision: { requestId: joinRequestId, decision: 'expired', membershipEpoch: epoch },
      });
    },
    dropRequestFromDirectory(joinRequestId: string) {
      pendingJoinRequests.delete(joinRequestId);
      decisions.delete(joinRequestId);
    },
  };
}

describe('Swarm pending join persistence, independent auto-claim, and cancelJoin', () => {
  it('auto-claims in the background after leaving settings or restarting, keeps /status pendingJoinRequestId owner-only, makes claimDecision idempotent, and never leaks credentials', async () => {
    const harness = createPendingJoinHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();

    const makeSvc = (dataDir: string, deviceName: string, pendingClaimIntervalMs = 25) =>
      createNetworkService({
        dataDir,
        deviceName,
        profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
        sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
        policy: { preloadServices: [], pendingClaimIntervalMs },
      });

    const svcA = makeSvc(dirA, 'Host-A', 25);
    let svcB = makeSvc(dirB, 'Joiner-B', 25);

    try {
      const regA = await svcA.account.register({ requestId: 'reg-a', accountId: 'alice' });
      const created = await svcA.account.createLoginTicket();
      const redeemed = await svcB.account.redeemLoginTicket({
        ticket: created.ticket,
        issuerId: created.issuerId,
        displayName: 'Joiner-B',
      });
      const joinRequestId = redeemed.joinRequest!.requestId;
      expect(redeemed.state).toBe('pending');
      expect(svcB.getNetwork()).toBeNull();

      // Status exposes pendingJoinRequestId while pending
      expect(await svcB.status()).toMatchObject({
        available: true,
        connected: false,
        accountState: 'pending',
        pendingJoinRequestId: joinRequestId,
      });

      // Verify zero credential/ticket leakage on disk while pending
      for (const file of await listAllFiles(dirB)) {
        const content = await readFile(file, 'utf8');
        expect(content).not.toContain(created.ticket);
        expect(content).not.toContain(regA.accountRecoveryKey);
      }

      // Close Gateway B (simulating restart while pending) and ensure background timers stop cleanly
      await svcB.close();
      const claimsAfterClose = harness.getClaimCallsFor(joinRequestId);
      await new Promise((r) => setTimeout(r, 80));
      expect(harness.getClaimCallsFor(joinRequestId)).toBe(claimsAfterClose);

      // Approve while B is offline/restarting
      await svcA.account.approve({
        requestId: 'app-b',
        joinRequestId,
        expectedEpoch: regA.membershipEpoch,
      });

      // Restart Gateway B: it MUST restore pending join and auto-claim without any UI/client call!
      svcB = makeSvc(dirB, 'Joiner-B', 25);
      await svcB.ready();

      await waitFor(() => svcB.getNetwork() !== null);
      const statusActive = await svcB.status();
      expect(statusActive).toMatchObject({
        available: true,
        connected: true,
        accountState: 'active',
      });
      expect(statusActive.pendingJoinRequestId).toBeUndefined();
      expect(statusActive.self?.accountId).toBe('alice');

      // Subsequent explicit claimDecision with the same ID MUST be idempotent and NOT invoke SDK again
      const callsBeforeIdempotent = harness.getClaimCallsFor(joinRequestId);
      const idempotentRes = await svcB.account.claimDecision({ joinRequestId });
      expect(idempotentRes).toMatchObject({
        state: 'active',
        self: statusActive.self,
        membershipEpoch: statusActive.membershipEpoch,
      });
      expect(harness.getClaimCallsFor(joinRequestId)).toBe(callsBeforeIdempotent);

      // Zero plaintext credentials on disk after activation
      for (const file of await listAllFiles(dirB)) {
        const content = await readFile(file, 'utf8');
        expect(content).not.toContain(created.ticket);
        expect(content).not.toContain('grant_');
        expect(content).not.toContain('sealed_');
      }
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close()]);
    }
  });

  it('cleans up persisted pending join on rejected, expired (and directory not_found), account switch, and signOut', async () => {
    const harness = createPendingJoinHarness();
    const dirA = await makeTempDir();
    const dirC = await makeTempDir();
    const dirD = await makeTempDir();
    const dirE = await makeTempDir();

    const makeSvc = (dataDir: string, deviceName: string) =>
      createNetworkService({
        dataDir,
        deviceName,
        profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
        sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
        policy: { preloadServices: [], pendingClaimIntervalMs: 25 },
      });

    const svcA = makeSvc(dirA, 'Host-A');
    let svcC = makeSvc(dirC, 'Rejected-C');
    let svcD = makeSvc(dirD, 'Expired-D');
    const svcE = makeSvc(dirE, 'Switch-E');

    try {
      const regA = await svcA.account.register({ requestId: 'reg-a', accountId: 'alice' });

      // 1) Rejected path
      const tC = await svcA.account.createLoginTicket();
      const redC = await svcC.account.redeemLoginTicket({ ticket: tC.ticket, issuerId: tC.issuerId });
      const reqC = redC.joinRequest!.requestId;
      await svcA.account.reject({ requestId: 'rej-c', joinRequestId: reqC, expectedEpoch: regA.membershipEpoch });

      await waitFor(async () => (await svcC.status()).accountState === 'rejected');
      const statusC = await svcC.status();
      expect(statusC.connected).toBe(false);
      expect(statusC.pendingJoinRequestId).toBeUndefined();
      // Idempotent claimDecision after background rejection
      expect(await svcC.account.claimDecision({ joinRequestId: reqC })).toEqual({ state: 'rejected' });
      // After restart, rejected pending join is cleaned up and device returns cleanly to signed_out
      await svcC.close();
      svcC = makeSvc(dirC, 'Rejected-C');
      const restartedC = await svcC.status();
      expect(restartedC.accountState).toBe('signed_out');
      expect(restartedC.pendingJoinRequestId).toBeUndefined();

      // 2) Expired path
      const tD = await svcA.account.createLoginTicket();
      const redD = await svcD.account.redeemLoginTicket({ ticket: tD.ticket, issuerId: tD.issuerId });
      const reqD = redD.joinRequest!.requestId;
      harness.expireRequest(reqD);

      await waitFor(async () => (await svcD.status()).accountState === 'expired');
      const statusD = await svcD.status();
      expect(statusD.connected).toBe(false);
      expect(statusD.pendingJoinRequestId).toBeUndefined();
      expect(await svcD.account.claimDecision({ joinRequestId: reqD })).toEqual({ state: 'expired' });
      await svcD.close();
      svcD = makeSvc(dirD, 'Expired-D');
      expect((await svcD.status()).pendingJoinRequestId).toBeUndefined();

      // 3) Account switch while pending (register new account clears pending) + signOut wipes keystore
      const tE = await svcA.account.createLoginTicket();
      const redE = await svcE.account.redeemLoginTicket({ ticket: tE.ticket, issuerId: tE.issuerId });
      expect((await svcE.status()).pendingJoinRequestId).toBe(redE.joinRequest!.requestId);

      const regE = await svcE.account.register({ requestId: 'reg-e', accountId: 'bob' });
      expect(regE.state).toBe('active');
      expect((await svcE.status()).pendingJoinRequestId).toBeUndefined();
      await svcE.account.signOut({ confirmRecoveryOrTransfer: true });
      const sealedE = JSON.parse(await readFile(path.join(dirE, 'swarm', 'network', 'keystore.sealed.json'), 'utf8'));
      expect(sealedE.entries).toEqual({});
    } finally {
      await Promise.allSettled([svcA.close(), svcC.close(), svcD.close(), svcE.close()]);
    }
  });

  it('supports POST /api/yuri/swarm/account/cancelJoin with local scope, never signs out active devices, and serializes against concurrent claims', async () => {
    let claimGate: Deferred<void> | null = null;
    let claimStarted: Deferred<void> | null = null;
    const harness = createPendingJoinHarness({
      beforeClaim: async (joinRequestId) => {
        if (claimGate && joinRequestId === 'req-race') {
          claimStarted?.resolve();
          await claimGate.promise;
        }
      },
    });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirRace = await makeTempDir();

    const makeSvc = (dataDir: string, deviceName: string, pendingClaimIntervalMs = 200) =>
      createNetworkService({
        dataDir,
        deviceName,
        profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
        sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
        policy: { preloadServices: [], pendingClaimIntervalMs },
      });

    const svcA = makeSvc(dirA, 'Host-A', 200);
    let svcB = makeSvc(dirB, 'Cancel-B', 200);
    const svcRace = makeSvc(dirRace, 'Race-C', 5_000);

    try {
      const regA = await svcA.account.register({ requestId: 'reg-a', accountId: 'alice' });

      // 1) Active device MUST reject cancelJoin with 409 already_signed_in and NEVER call signOut()
      const activeCancelRes = await svcA.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/cancelJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ joinRequestId: 'any-id' }),
        }),
      );
      expect(activeCancelRes.status).toBe(409);
      expect(await activeCancelRes.json()).toMatchObject({ code: 'already_signed_in' });
      expect(harness.getSignOutCalls()).toBe(0);
      expect(svcA.getNetwork()).not.toBeNull();

      // 2) Pending device: mismatched joinRequestId returns 404 and keeps pending active
      const tB = await svcA.account.createLoginTicket();
      const redB = await svcB.account.redeemLoginTicket({ ticket: tB.ticket, issuerId: tB.issuerId });
      const reqB = redB.joinRequest!.requestId;

      const mismatchCancel = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/cancelJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ joinRequestId: 'wrong-request-id' }),
        }),
      );
      expect(mismatchCancel.status).toBe(404);
      expect(await mismatchCancel.json()).toMatchObject({ code: 'not_found' });
      expect((await svcB.status()).pendingJoinRequestId).toBe(reqB);

      // 3) Matching joinRequestId cancels locally, clears pending, never calls signOut, and allows new login
      const okCancel = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/cancelJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ joinRequestId: reqB }),
        }),
      );
      expect(okCancel.status).toBe(200);
      expect(okCancel.headers.get('cache-control')).toContain('no-store');
      expect(await okCancel.json()).toEqual({
        cancelled: true,
        scope: 'local',
        joinRequestId: reqB,
        state: 'signed_out',
      });
      expect(harness.getSignOutCalls()).toBe(0);
      expect(await svcB.status()).toMatchObject({
        available: true,
        connected: false,
        accountState: 'signed_out',
        reason: 'not_signed_in',
      });
      expect((await svcB.status()).pendingJoinRequestId).toBeUndefined();

      // An old window must not resume the cancelled request via an explicit claim.
      const claimsBeforeCancelRetry = harness.getClaimCallsFor(reqB);
      await expect(svcB.account.claimDecision({ joinRequestId: reqB })).rejects.toMatchObject({ code: 'not_found' });
      expect(harness.getClaimCallsFor(reqB)).toBe(claimsBeforeCancelRetry);

      // Restart after cancelJoin stays signed_out (does not resurrect old pending join)
      await svcB.close();
      svcB = makeSvc(dirB, 'Cancel-B', 200);
      const afterRestartB = await svcB.status();
      expect(afterRestartB.accountState).toBe('signed_out');
      expect(afterRestartB.pendingJoinRequestId).toBeUndefined();

      // Can immediately start a new login ticket after cancel
      const tB2 = await svcA.account.createLoginTicket();
      const redB2 = await svcB.account.redeemLoginTicket({ ticket: tB2.ticket, issuerId: tB2.issuerId });
      expect(redB2.state).toBe('pending');
      await expect(svcB.account.claimDecision({ joinRequestId: reqB })).rejects.toMatchObject({ code: 'not_found' });
      expect((await svcB.status()).pendingJoinRequestId).toBe(redB2.joinRequest!.requestId);

      // 4) Concurrent claim + cancelJoin race: if in-flight claim wins approval, cancelJoin MUST NOT report cancelled or sign out!
      const tRace = await svcA.account.createLoginTicket();
      const redRace = await svcRace.account.redeemLoginTicket({
        ticket: tRace.ticket,
        issuerId: tRace.issuerId,
        requestId: 'req-race',
      });
      expect(redRace.joinRequest!.requestId).toBe('req-race');

      // Approve on A, then start a gated claim on Race-C and invoke cancelJoin while claim is in flight
      await svcA.account.approve({
        requestId: 'app-race',
        joinRequestId: 'req-race',
        expectedEpoch: regA.membershipEpoch,
      });

      claimGate = makeDeferred<void>();
      claimStarted = makeDeferred<void>();

      const inFlightClaimPromise = svcRace.account.claimDecision({ joinRequestId: 'req-race' });
      await claimStarted.promise;

      // Also verify second concurrent claim coalesces with the first (single-flight)
      const coalescedClaimPromise = svcRace.account.claimDecision({ joinRequestId: 'req-race' });
      expect(harness.getClaimCallsFor('req-race')).toBe(1);

      const raceCancelPromise = svcRace.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/cancelJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ joinRequestId: 'req-race' }),
        }),
      );

      // Release the in-flight claim -> approval lands!
      claimGate.resolve();
      const [c1, c2, raceCancelRes] = await Promise.all([
        inFlightClaimPromise,
        coalescedClaimPromise,
        raceCancelPromise,
      ]);
      expect(c1.state).toBe('active');
      expect(c2.state).toBe('active');
      expect(raceCancelRes.status).toBe(409);
      expect(await raceCancelRes.json()).toMatchObject({ code: 'already_signed_in' });
      expect(harness.getSignOutCalls()).toBe(0);
      expect(svcRace.getNetwork()).not.toBeNull();
      expect((await svcRace.status()).connected).toBe(true);
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcRace.close()]);
    }
  });
});
