import crypto from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createNetworkService,
  isSwarmNetworkError,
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
  const dir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-login-ticket-'));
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

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTicketHarness(opts: {
  issuerId?: string;
  ticketTtlMs?: number;
  now?: () => number;
  onRedeemError?: (ticket: string) => Error | null;
  forceUnexpectedActiveRedeem?: boolean;
  omitTicketMethods?: boolean;
  returnMalformedTicket?: string;
  directoryAvailable?: () => boolean;
  denySavedSession?: boolean;
} = {}) {
  const issuerId = opts.issuerId ?? 'a'.repeat(64);
  const now = opts.now ?? (() => Date.now());
  const ticketTtlMs = opts.ticketTtlMs ?? 60_000;
  let epoch = 1;
  let redeemCalls = 0;
  let createCalls = 0;

  interface NodeState {
    appId: string;
    instanceId: string;
    deviceId: string;
    displayName: string;
    keyStore: TandemKeyStore;
    membership: TandemMembership | null;
  }

  interface TicketRecord {
    ticket: string;
    accountId: string;
    networkId: string;
    issuerDeviceId: string;
    issuedEpoch: number;
    expiresAt: number;
    used: boolean;
  }

  const nodes = new Map<string, NodeState>();
  const tickets = new Map<string, TicketRecord>();
  const pendingJoinRequests = new Map<string, { req: TandemJoinRequest; node: NodeState; accountId: string }>();
  const decisions = new Map<string, { decision: TandemJoinDecision; membership?: TandemMembership; grant?: string }>();
  const revokedDevices = new Set<string>();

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
      const node: NodeState = {
        appId,
        instanceId: profile.instanceId,
        deviceId,
        displayName: profile.displayName ?? deviceId,
        keyStore,
        membership: null,
      };
      nodes.set(profile.instanceId, node);
      const denied = opts.denySavedSession && Boolean(await keyStore.get('tandem.session.grant'));

      const accountBase: TandemNetworkHandle['account'] = {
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
            issuedAt: now(),
            expiresAt: now() + 3_600_000,
          };
          node.membership = membership;
          const grant = `grant_${node.instanceId}_${epoch}`;
          await keyStore.set('tandem.session.grant', new TextEncoder().encode(grant));
          return { membership, networkId, accountRecoveryKey: `rec_${params.accountId}`, appInstanceGrant: grant };
        },

        async signIn(params) {
          const joinRequest: TandemJoinRequest = {
            requestId: params.requestId,
            appId,
            networkId: params.networkId,
            deviceIdentity: node.deviceId,
            displayName: params.displayName ?? node.displayName,
            expiresAt: now() + 60_000,
          };
          pendingJoinRequests.set(params.requestId, { req: joinRequest, node, accountId: params.accountId });
          return { state: 'pending', joinRequest };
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
            issuedAt: now(),
            expiresAt: now() + 3_600_000,
          };
          const grant = `grant_${pending.node.instanceId}_${epoch}`;
          const decision: TandemJoinDecision = {
            requestId: params.joinRequestId,
            decision: 'approved',
            approver: node.membership.principal,
            membershipEpoch: epoch,
            sealedGrant: grant,
          };
          pendingJoinRequests.delete(params.joinRequestId);
          decisions.set(params.joinRequestId, { decision, membership, grant });
          node.membership = { ...node.membership, membershipEpoch: epoch };
          return decision;
        },

        async reject(params) {
          if (!node.membership) throw makeErr('denied', 'Not signed in');
          if (params.expectedEpoch !== epoch) {
            throw makeErr('stale_membership', 'Epoch mismatch', { latestEpoch: epoch });
          }
          pendingJoinRequests.delete(params.joinRequestId);
          const decision: TandemJoinDecision = {
            requestId: params.joinRequestId,
            decision: 'rejected',
            approver: node.membership.principal,
            membershipEpoch: epoch,
          };
          decisions.set(params.joinRequestId, { decision });
          return decision;
        },

        async claimDecision(joinRequestId) {
          const found = decisions.get(joinRequestId);
          if (!found) return { state: 'pending' };
          if (found.decision.decision === 'rejected') return { state: 'rejected', decision: found.decision };
          if (found.membership) {
            node.membership = found.membership;
            await keyStore.set('tandem.session.grant', new TextEncoder().encode(found.grant ?? 'grant'));
            return { state: 'active', membership: found.membership, decision: found.decision, appInstanceGrant: found.grant };
          }
          return { state: 'expired', decision: found.decision };
        },

        async revoke(params) {
          if (!node.membership) throw makeErr('denied', 'Not signed in');
          epoch += 1;
          revokedDevices.add(params.targetDeviceId);
          for (const peer of nodes.values()) {
            if (peer.deviceId === params.targetDeviceId) peer.membership = null;
          }
          return { membershipEpoch: epoch, revokedDeviceId: params.targetDeviceId };
        },

        async recover() {
          throw makeErr('unsupported', 'unused');
        },

        async signOut() {
          node.membership = null;
          await keyStore.delete('tandem.session.grant');
        },

        async status() {
          if (denied) return { available: true, connected: false, membershipEpoch: epoch, devices: [], reason: 'denied' };
          if (opts.directoryAvailable && !opts.directoryAvailable()) {
            return { available: false, connected: false, membershipEpoch: epoch, devices: [], reason: 'unavailable' };
          }
          const active = node.membership && !revokedDevices.has(node.deviceId);
          const devices = active
            ? [...nodes.values()]
                .filter((n) => n.membership && !revokedDevices.has(n.deviceId) && n.membership.principal.accountId === node.membership!.principal.accountId)
                .map((n) => ({ deviceId: n.deviceId, name: n.displayName, online: true, services: [] }))
            : [];
          return {
            available: true,
            connected: Boolean(active),
            self: active ? node.membership!.principal : undefined,
            membershipEpoch: epoch,
            devices,
            pendingCount: pendingJoinRequests.size,
            reason: revokedDevices.has(node.deviceId) ? 'revoked' : active ? undefined : 'not_signed_in',
          };
        },
      };

      if (!opts.omitTicketMethods) {
        accountBase.createLoginTicket = async () => {
          createCalls += 1;
          if (!node.membership || revokedDevices.has(node.deviceId)) {
            throw makeErr('denied', 'Active membership required');
          }
          const ticket = opts.returnMalformedTicket ?? crypto.randomBytes(32).toString('hex');
          const expiresAt = now() + ticketTtlMs;
          tickets.set(ticket, {
            ticket,
            accountId: node.membership.principal.accountId,
            networkId: node.membership.principal.networkId,
            issuerDeviceId: node.deviceId,
            issuedEpoch: epoch,
            expiresAt,
            used: false,
          });
          return { ticket, expiresAt };
        };

        accountBase.redeemLoginTicket = async (params) => {
          if (denied) throw makeErr('denied', 'Already signed in');
          redeemCalls += 1;
          const customErr = opts.onRedeemError?.(params.ticket);
          if (customErr) throw customErr;
          const record = tickets.get(params.ticket);
          if (!record) throw makeErr('denied', 'Invalid login ticket');
          if (record.used) throw makeErr('denied', 'Login ticket already used');
          if (now() >= record.expiresAt) throw makeErr('expired', 'Login ticket expired');
          if (record.issuedEpoch !== epoch || revokedDevices.has(record.issuerDeviceId)) {
            throw makeErr('denied', 'Login ticket invalidated');
          }
          const issuerNode = [...nodes.values()].find((n) => n.deviceId === record.issuerDeviceId);
          if (!issuerNode?.membership) {
            throw makeErr('denied', 'Login ticket issuer signed out');
          }
          record.used = true;

          if (opts.forceUnexpectedActiveRedeem) {
            const principal: TandemPrincipal = {
              issuerId: profile.issuerId || issuerId,
              accountId: record.accountId,
              networkId: record.networkId,
              appId,
              deviceId: node.deviceId,
              instanceId: node.instanceId,
            };
            const membership: TandemMembership = {
              principal,
              membershipEpoch: epoch,
              allowedServices: ['*'],
              issuedAt: now(),
              expiresAt: now() + 3_600_000,
            };
            return {
              state: 'active',
              accountId: record.accountId,
              networkId: record.networkId,
              membership,
              appInstanceGrant: 'unexpected-grant',
            };
          }

          const joinRequest: TandemJoinRequest = {
            requestId: params.requestId,
            appId,
            networkId: record.networkId,
            deviceIdentity: node.deviceId,
            displayName: params.displayName ?? node.displayName,
            expiresAt: now() + 60_000,
          };
          pendingJoinRequests.set(params.requestId, { req: joinRequest, node, accountId: record.accountId });
          return {
            state: 'pending',
            accountId: record.accountId,
            networkId: record.networkId,
            joinRequest,
          };
        };
      }

      return {
        account: accountBase,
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
    getRedeemCalls: () => redeemCalls,
    getCreateCalls: () => createCalls,
  };
}

describe('Swarm login ticket wiring (createLoginTicket & redeemLoginTicket)', () => {
  it('issues a ticket from an active member, redeems into pending only, approves/claims to active, rejects another, blocks replay, and never persists or logs the ticket', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    const harness = createTicketHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const makeSvc = (dataDir: string, deviceName: string) =>
      createNetworkService({
        dataDir,
        deviceName,
        profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
        sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
        policy: { preloadServices: [] },
      });

    const svcA = makeSvc(dirA, 'Issuer-A');
    const svcB = makeSvc(dirB, 'Joiner-B');
    const svcC = makeSvc(dirC, 'Rejected-C');

    try {
      // Unauthenticated node cannot create a login ticket
      const unauthCreate = await svcA.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/createLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      expect(unauthCreate.status).toBe(401);
      expect(await unauthCreate.json()).toMatchObject({ code: 'not_signed_in' });
      expect(harness.getCreateCalls()).toBe(0);

      // Register A
      const regA = await svcA.account.register({ requestId: 'reg-a', accountId: 'alice' });
      expect(regA.state).toBe('active');

      // A issues ticket 1 via HTTP
      const createRes1 = await svcA.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/createLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      expect(createRes1.status).toBe(200);
      expect(createRes1.headers.get('cache-control')).toContain('no-store');
      const created1 = (await createRes1.json()) as { ticket: string; expiresAt: number; issuerId: string };
      expect(created1.ticket).toMatch(/^[0-9a-f]{64}$/);
      expect(created1.issuerId).toBe(harness.issuerId);
      expect(typeof created1.expiresAt).toBe('number');
      expect(created1.expiresAt).toBeGreaterThan(Date.now());

      // B redeems ticket 1 via HTTP -> pending only, NO resources before approval!
      const redeemResB = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: created1.ticket, issuerId: created1.issuerId, displayName: 'Joiner-B' }),
        }),
      );
      expect(redeemResB.status).toBe(200);
      expect(redeemResB.headers.get('cache-control')).toContain('no-store');
      const redeemedB = (await redeemResB.json()) as {
        state: string;
        accountId: string;
        networkId: string;
        joinRequest?: TandemJoinRequest;
      };
      expect(redeemedB.state).toBe('pending');
      expect(redeemedB.accountId).toBe('alice');
      expect(redeemedB.networkId).toBe(regA.networkId);
      expect(redeemedB.joinRequest?.requestId).toBeTruthy();
      expect(svcB.getNetwork()).toBeNull();
      expect(await svcB.status()).toMatchObject({ available: true, connected: false, accountState: 'pending', devices: [] });

      // Replay of ticket 1 on C MUST fail and never echo the ticket
      const replayRes = await svcC.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: created1.ticket, issuerId: created1.issuerId }),
        }),
      );
      expect(replayRes.status).toBeGreaterThanOrEqual(400);
      const replayText = await replayRes.text();
      expect(replayText).not.toContain(created1.ticket);
      expect(svcC.getNetwork()).toBeNull();

      // A sees B in pending list, approves, and B claims decision to become active
      const pending = await svcA.account.listPending();
      expect(pending.some((p) => p.requestId === redeemedB.joinRequest!.requestId)).toBe(true);
      await svcA.account.approve({
        requestId: 'app-b',
        joinRequestId: redeemedB.joinRequest!.requestId,
        expectedEpoch: (await svcA.status()).membershipEpoch!,
      });
      const claimedB = await svcB.account.claimDecision({ joinRequestId: redeemedB.joinRequest!.requestId });
      expect(claimedB.state).toBe('active');
      expect(claimedB.self?.accountId).toBe('alice');
      expect(svcB.getNetwork()).not.toBeNull();

      // A issues ticket 2 -> C redeems -> A rejects -> C stays disconnected
      const created2 = await svcA.account.createLoginTicket();
      const redeemedC = await svcC.account.redeemLoginTicket({
        ticket: created2.ticket,
        issuerId: created2.issuerId,
        displayName: 'Rejected-C',
      });
      expect(redeemedC.state).toBe('pending');
      expect(svcC.getNetwork()).toBeNull();
      await svcA.account.reject({
        requestId: 'rej-c',
        joinRequestId: redeemedC.joinRequest!.requestId,
        expectedEpoch: (await svcA.status()).membershipEpoch!,
      });
      const claimedC = await svcC.account.claimDecision({ joinRequestId: redeemedC.joinRequest!.requestId });
      expect(claimedC.state).toBe('rejected');
      expect(svcC.getNetwork()).toBeNull();

      // Verify ZERO ticket persistence on disk across all nodes and ZERO ticket in observations or console logs
      for (const dir of [dirA, dirB, dirC]) {
        for (const file of await listAllFiles(dir)) {
          const content = await readFile(file, 'utf8');
          expect(content).not.toContain(created1.ticket);
          expect(content).not.toContain(created2.ticket);
        }
      }
      for (const svc of [svcA, svcB, svcC]) {
        const obs = JSON.stringify(svc.getObservations());
        expect(obs).not.toContain(created1.ticket);
        expect(obs).not.toContain(created2.ticket);
      }
      const allLogs = [logSpy, warnSpy, errorSpy, infoSpy].flatMap((s) => s.mock.calls).flat().map(String).join('\n');
      expect(allLogs).not.toContain(created1.ticket);
      expect(allLogs).not.toContain(created2.ticket);
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close(), svcC.close()]);
    }
  });

  it('rejects issuerId mismatch, signed-in implicit switch, client account/directory overrides, invalid formats, and query params BEFORE touching SDK', async () => {
    const harness = createTicketHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const otherIssuer = 'b'.repeat(64);

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'SignedIn-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'Fresh-B',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
    });

    try {
      await svcA.account.register({ requestId: 'reg-a', accountId: 'alice' });
      const created = await svcA.account.createLoginTicket();
      const ticket = created.ticket;

      // 1) issuerId mismatch MUST fail with 403 issuer_mismatch BEFORE calling SDK (0 SDK calls!)
      const mismatchRes = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket, issuerId: otherIssuer }),
        }),
      );
      expect(mismatchRes.status).toBe(403);
      const mismatchBody = await mismatchRes.text();
      expect(JSON.parse(mismatchBody)).toMatchObject({ code: 'issuer_mismatch' });
      expect(mismatchBody).not.toContain(ticket);
      expect(harness.getRedeemCalls()).toBe(0);

      // 2) Already signed-in device A MUST refuse implicit switch (409 already_signed_in) BEFORE calling SDK (ticket remains unconsumed!)
      const alreadySignedInRes = await svcA.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket, issuerId: harness.issuerId }),
        }),
      );
      expect(alreadySignedInRes.status).toBe(409);
      const alreadyBody = await alreadySignedInRes.text();
      expect(JSON.parse(alreadyBody)).toMatchObject({ code: 'already_signed_in' });
      expect(alreadyBody).not.toContain(ticket);
      expect(harness.getRedeemCalls()).toBe(0);
      expect(svcA.getNetwork()?.self.accountId).toBe('alice');

      // 3) Client-supplied accountId / networkId / directoryUrl / relayUrl MUST be rejected BEFORE calling SDK
      for (const forbidden of [
        { ticket, issuerId: harness.issuerId, accountId: 'victim' },
        { ticket, issuerId: harness.issuerId, networkId: 'net_victim' },
        { ticket, issuerId: harness.issuerId, directoryUrl: 'https://evil.example' },
        { ticket, issuerId: harness.issuerId, relayUrl: 'wss://evil.example' },
      ]) {
        const res = await svcB.handleHttp(
          new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(forbidden),
          }),
        );
        expect(res.status).toBe(400);
        const text = await res.text();
        expect(JSON.parse(text)).toMatchObject({ code: 'invalid_argument' });
        expect(text).not.toContain(ticket);
      }
      expect(harness.getRedeemCalls()).toBe(0);

      // 4) Non-empty body on createLoginTicket MUST be rejected
      const badCreate = await svcA.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/createLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ issuerId: otherIssuer }),
        }),
      );
      expect(badCreate.status).toBe(400);
      expect(await badCreate.json()).toMatchObject({ code: 'invalid_argument' });

      // 5) Query params on ticket endpoints MUST be rejected without echoing the query/ticket
      const queryRes = await svcB.handleHttp(
        new Request(`http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket?ticket=${ticket}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket, issuerId: harness.issuerId }),
        }),
      );
      expect(queryRes.status).toBe(400);
      const queryText = await queryRes.text();
      expect(queryText).not.toContain(ticket);
      expect(harness.getRedeemCalls()).toBe(0);

      // 6) Invalid ticket format (uppercase / wrong length) MUST fail without echoing ticket
      const upperTicket = 'A'.repeat(64);
      const badFmtRes = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: upperTicket, issuerId: harness.issuerId }),
        }),
      );
      expect(badFmtRes.status).toBe(400);
      const badFmtText = await badFmtRes.text();
      expect(badFmtText).not.toContain(upperTicket);
      expect(harness.getRedeemCalls()).toBe(0);

      // 7) Because none of the rejected requests touched the SDK, the one-time ticket is STILL valid for legitimate B!
      const validRedeem = await svcB.account.redeemLoginTicket({
        ticket,
        issuerId: harness.issuerId,
        displayName: 'Fresh-B',
      });
      expect(validRedeem.state).toBe('pending');
      expect(validRedeem.accountId).toBe('alice');
      expect(harness.getRedeemCalls()).toBe(1);
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close()]);
    }
  });

  it('maps expired login tickets to HTTP 410 ticket_expired without echoing the ticket', async () => {
    let clock = 1_700_000_000_000;
    const harness = createTicketHarness({ now: () => clock, ticketTtlMs: 30_000 });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'Clock-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
      now: () => clock,
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'Clock-B',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
      now: () => clock,
    });

    try {
      await svcA.account.register({ requestId: 'reg-exp', accountId: 'alice' });
      const created = await svcA.account.createLoginTicket();
      clock += 31_000;

      const expiredRes = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: created.ticket, issuerId: created.issuerId }),
        }),
      );
      expect(expiredRes.status).toBe(410);
      const bodyText = await expiredRes.text();
      expect(JSON.parse(bodyText)).toMatchObject({ code: 'ticket_expired' });
      expect(bodyText).not.toContain(created.ticket);
      expect(svcB.getNetwork()).toBeNull();
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close()]);
    }
  });

  it.each(['signIn', 'redeemLoginTicket'])('accepts %s after the directory denied a saved session on restart', async action => {
    const harness = createTicketHarness({ denySavedSession: true });
    const open = (dataDir: string) => createNetworkService({
      dataDir, deviceName: 'Restart',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
    });
    const dir = await makeTempDir();
    const old = open(dir);
    await old.account.register({ accountId: 'old' });
    await old.close();
    const issuer = open(await makeTempDir());
    const restarted = open(dir);
    try {
      await issuer.account.register({ accountId: 'alice' });
      const { ticket } = await issuer.account.createLoginTicket();
      expect(await restarted.status()).toMatchObject({ accountState: 'signed_out', reason: 'denied' });
      const response = await restarted.handleHttp(new Request(`http://localhost/api/yuri/swarm/account/${action}`, {
        method: 'POST', body: JSON.stringify({ issuerId: harness.issuerId, ...(action === 'signIn'
          ? { accountId: 'alice', networkId: `net-${'a'.repeat(32)}` } : { ticket }) }),
      }));
      expect(await response.json()).toMatchObject({ state: 'pending' });
      expect((await restarted.status()).accountState).toBe('pending');
    } finally {
      await Promise.all([issuer.close(), restarted.close()]);
    }
  });

  it('refuses implicit switch when a persisted login is temporarily offline awaiting directory recovery', async () => {
    let dirOnline = true;
    const harness = createTicketHarness({ directoryAvailable: () => dirOnline });
    const dirA = await makeTempDir();

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'Offline-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      policy: { allowOfflineDirect: false, reconnectIntervalMs: 60_000, preloadServices: [] },
    });

    try {
      await svcA.account.register({ requestId: 'reg-off', accountId: 'alice' });
      const created = await svcA.account.createLoginTicket();

      // Directory goes offline -> svcA enters offline/pendingSessionRestore state
      dirOnline = false;
      const st = await svcA.status();
      expect(st.connected).toBe(false);
      expect(st.reason).toBe('directory_offline');

      // Even while offline (activeNetwork is null), redeeming a login ticket MUST be rejected as already_signed_in!
      await expect(
        svcA.account.redeemLoginTicket({ ticket: created.ticket, issuerId: harness.issuerId }),
      ).rejects.toSatisfy((err: unknown) => isSwarmNetworkError(err) && err.code === 'already_signed_in');
      expect(harness.getRedeemCalls()).toBe(0);
    } finally {
      await svcA.close();
    }
  });

  it('redacts raw ticket values from SDK errors and refuses unexpected direct activation from redeemLoginTicket', async () => {
    const leakyHarness = createTicketHarness({
      onRedeemError: (ticket) =>
        Object.assign(
          new Error(`directory rejected yuri://login?issuer=${'a'.repeat(64)}&ticket=${ticket} for ticket=${ticket}`),
          { code: 'denied' },
        ),
    });
    const dir1 = await makeTempDir();
    const svc1 = createNetworkService({
      dataDir: dir1,
      deviceName: 'Leaky-Err',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: leakyHarness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: leakyHarness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
    });

    const activeHarness = createTicketHarness({ forceUnexpectedActiveRedeem: true });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'Issuer',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: activeHarness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: activeHarness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'Joiner',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: activeHarness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: activeHarness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
    });

    try {
      const secretTicket = 'f'.repeat(64);
      const res = await svc1.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: secretTicket, issuerId: leakyHarness.issuerId }),
        }),
      );
      expect(res.status).toBe(403);
      const bodyText = await res.text();
      expect(bodyText).not.toContain(secretTicket);
      expect(bodyText).not.toContain('yuri://login');

      // Unexpected active response from SDK MUST be refused and never activate network without approval
      await svcA.account.register({ requestId: 'reg-active', accountId: 'alice' });
      const created = await svcA.account.createLoginTicket();
      await expect(
        svcB.account.redeemLoginTicket({ ticket: created.ticket, issuerId: activeHarness.issuerId }),
      ).rejects.toSatisfy((err: unknown) => isSwarmNetworkError(err) && err.code === 'protocol_error');
      expect(svcB.getNetwork()).toBeNull();
    } finally {
      await Promise.allSettled([svc1.close(), svcA.close(), svcB.close()]);
    }
  });

  it('returns unsupported (503) when the loaded SDK does not implement login ticket methods', async () => {
    const harness = createTicketHarness({ omitTicketMethods: true });
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'OldSDK-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'OldSDK-B',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      policy: { preloadServices: [] },
    });

    try {
      await svcA.account.register({ requestId: 'reg-old', accountId: 'alice' });
      const createRes = await svcA.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/createLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      expect(createRes.status).toBe(503);
      expect(await createRes.json()).toMatchObject({ code: 'unsupported' });

      const redeemRes = await svcB.handleHttp(
        new Request('http://127.0.0.1/api/yuri/swarm/account/redeemLoginTicket', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: 'c'.repeat(64), issuerId: harness.issuerId }),
        }),
      );
      expect(redeemRes.status).toBe(503);
      expect(await redeemRes.json()).toMatchObject({ code: 'unsupported' });
    } finally {
      await Promise.allSettled([svcA.close(), svcB.close()]);
    }
  });
});
