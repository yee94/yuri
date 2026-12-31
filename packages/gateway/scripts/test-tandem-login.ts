import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const sdkPath = process.env.YURI_TANDEM_SDK_PATH;
const nativeLibPath = process.env.YURI_TANDEM_NATIVE_LIB ?? process.env.TANDEM_SDK_LIB_PATH;
assert.ok(
  sdkPath && nativeLibPath,
  'Set YURI_TANDEM_SDK_PATH and YURI_TANDEM_NATIVE_LIB before running test-tandem-login.ts',
);

const HEX64_RE = /^[0-9a-f]{64}$/;
const issuedTickets: string[] = [];
const capturedConsoleLines: string[] = [];

const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

function recordConsole(args: unknown[]): void {
  capturedConsoleLines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
}

console.log = (...args: unknown[]) => {
  recordConsole(args);
};
console.info = (...args: unknown[]) => {
  recordConsole(args);
};
console.warn = (...args: unknown[]) => {
  recordConsole(args);
};
console.error = (...args: unknown[]) => {
  recordConsole(args);
};

async function listAllFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listAllFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

const root = await mkdtemp(join(tmpdir(), 'yuri-tandem-login-'));
const teardown: Array<() => Promise<void>> = [];

const results: Record<string, boolean> = {};

try {
  Object.assign(process.env, {
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_DATA_HOME: join(root, 'data'),
  });

  const { TandemDirectoryServer } = (await import(pathToFileURL(resolve(sdkPath)).href)) as {
    TandemDirectoryServer: {
      start(opts: {
        host: string;
        port: number;
        dataDir?: string;
        nativeLibPath?: string;
        allowSelfRegistration?: boolean;
      }): Promise<{
        directoryUrl: string;
        relayUrl: string;
        issuerId: string;
        close(): Promise<void>;
      }>;
    };
  };

  const authorityPrimary = await TandemDirectoryServer.start({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(root, 'authority-primary'),
    nativeLibPath: resolve(nativeLibPath),
    allowSelfRegistration: true,
  });
  teardown.push(() => authorityPrimary.close());

  const authorityOther = await TandemDirectoryServer.start({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(root, 'authority-other'),
    nativeLibPath: resolve(nativeLibPath),
    allowSelfRegistration: true,
  });
  teardown.push(() => authorityOther.close());
  assert.notEqual(authorityPrimary.issuerId, authorityOther.issuerId, 'Test authorities must have distinct issuerIds');

  Object.assign(process.env, {
    YURI_TANDEM_SDK_PATH: resolve(sdkPath),
    YURI_TANDEM_NATIVE_LIB: resolve(nativeLibPath),
    YURI_TANDEM_DIRECTORY_URL: authorityPrimary.directoryUrl,
    YURI_TANDEM_RELAY_URL: authorityPrimary.relayUrl,
    YURI_TANDEM_ISSUER_ID: authorityPrimary.issuerId,
  });

  const { startGatewayServer } = await import('../src/server.ts');

  async function openNode(name: string) {
    const dataDir = join(root, `node-${name}`);
    const gateway = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      runtime: 'test',
      dataDir,
      attachSignals: false,
      opencodeMode: 'builtin',
      opencodeWorkspaceDir: root,
      messageQueueDispatchIntervalMs: 0,
    });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      await gateway.stop();
    };
    teardown.push(stop);

    const ownerToken = await gateway.ensureDesktopLocalClientToken();
    const base = `http://127.0.0.1:${gateway.getPort()}/api/yuri/swarm`;

    async function rawFetch(
      subpath: string,
      opts: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      } = {},
    ) {
      const url = subpath.startsWith('/') ? `http://127.0.0.1:${gateway.getPort()}${subpath}` : `${base}/${subpath}`;
      return fetch(url, {
        method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
        headers: opts.headers,
        body: opts.body,
      });
    }

    async function call<T = Record<string, unknown>>(
      subpath: string,
      input?: unknown,
      expectedStatus = 200,
    ): Promise<{ status: number; json: T; text: string; headers: Headers }> {
      const response = await rawFetch(subpath, {
        method: input === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${ownerToken}`,
          ...(input !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: input !== undefined ? JSON.stringify(input) : undefined,
      });
      const text = await response.text();
      if (response.status !== expectedStatus) {
        let safeDetail = '';
        try {
          const parsed = JSON.parse(text) as { code?: unknown; error?: unknown };
          safeDetail = ` code=${String(parsed.code ?? '')} error=${String(parsed.error ?? '')}`;
        } catch {
          // ignore non-json body
        }
        assert.equal(
          response.status,
          expectedStatus,
          `${name} ${subpath} expected HTTP ${expectedStatus}, got ${response.status}${safeDetail}`,
        );
      }
      return {
        status: response.status,
        json: JSON.parse(text) as T,
        text,
        headers: response.headers,
      };
    }

    const st = await call<{ available: boolean; connected: boolean; reason?: string }>('status');
    assert.equal(st.json.available, true, `${name} Tandem SDK should be available (reason=${st.json.reason})`);
    assert.equal(st.json.connected, false, `${name} should start disconnected`);

    return { name, dataDir, gateway, ownerToken, rawFetch, call, stop };
  }

  const nodeA = await openNode('A');
  const nodeB = await openNode('B');
  const nodeC = await openNode('C');
  const nodeD = await openNode('D');
  const nodeOther = await openNode('OtherAccount');

  // 1) Strict owner-only enforcement on createLoginTicket and redeemLoginTicket
  {
    const paired = await nodeA.gateway.auth.clients.createClient({ clientKind: 'desktop', authMethod: 'pairing' });
    const mobile = await nodeA.gateway.auth.clients.createClient({ clientKind: 'mobile', authMethod: 'password' });
    const nonOwnerHeaders: Array<Record<string, string>> = [
      { authorization: `Bearer ${paired.token}`, 'content-type': 'application/json' },
      { authorization: `Bearer ${mobile.token}`, 'content-type': 'application/json' },
      { 'x-yuri-relay-connection': 'legacy-relay', 'content-type': 'application/json' },
      { authorization: 'Bearer invalid-token', 'content-type': 'application/json' },
    ];
    for (const headers of nonOwnerHeaders) {
      const rCreate = await nodeA.rawFetch('account/createLoginTicket', { method: 'POST', headers, body: '{}' });
      assert.equal(rCreate.status, 403, 'Non-owner createLoginTicket must return 403');
      const rRedeem = await nodeA.rawFetch('account/redeemLoginTicket', {
        method: 'POST',
        headers,
        body: JSON.stringify({ ticket: '0'.repeat(64), issuerId: authorityPrimary.issuerId }),
      });
      assert.equal(rRedeem.status, 403, 'Non-owner redeemLoginTicket must return 403');
    }

    // Non-JSON content-type rejected with 415
    const rPlain = await nodeA.rawFetch('account/createLoginTicket', {
      method: 'POST',
      headers: { authorization: `Bearer ${nodeA.ownerToken}`, 'content-type': 'text/plain' },
      body: '{}',
    });
    assert.equal(rPlain.status, 415);

    // Unauthenticated (not signed in) owner cannot create a ticket
    const rNotSignedIn = await nodeA.call<{ code: string }>('account/createLoginTicket', {}, 401);
    assert.equal(rNotSignedIn.json.code, 'not_signed_in');
    results.ownerAndAuthGuards = true;
  }

  // 2) Register Node A and Node OtherAccount on primary directory
  const accountIdA = `login-acct-a-${randomUUID()}`;
  const accountIdOther = `login-acct-other-${randomUUID()}`;
  const regA = await nodeA.call<{
    state: string;
    networkId: string;
    self: { issuerId: string; accountId: string; networkId: string; deviceId: string; instanceId: string };
    membershipEpoch: number;
  }>('account/register', { accountId: accountIdA, displayName: 'Node-A' }, 200);
  assert.equal(regA.json.state, 'active');
  assert.equal(regA.json.self.issuerId, authorityPrimary.issuerId);

  const regOther = await nodeOther.call<{ state: string; networkId: string }>(
    'account/register',
    { accountId: accountIdOther, displayName: 'Node-Other' },
    200,
  );
  assert.equal(regOther.json.state, 'active');

  // 3) Node A creates login ticket #1
  const created1 = await nodeA.call<{ ticket: string; expiresAt: number; issuerId: string }>(
    'account/createLoginTicket',
    {},
    200,
  );
  assert.ok(created1.headers.get('cache-control')?.includes('no-store'));
  assert.match(created1.json.ticket, HEX64_RE);
  assert.equal(created1.json.issuerId, authorityPrimary.issuerId);
  assert.ok(Number.isSafeInteger(created1.json.expiresAt) && created1.json.expiresAt > Date.now());
  issuedTickets.push(created1.json.ticket);

  // Reject non-empty body and query params on ticket endpoints
  const badCreateBody = await nodeA.call<{ code: string }>(
    'account/createLoginTicket',
    { issuerId: authorityOther.issuerId },
    400,
  );
  assert.equal(badCreateBody.json.code, 'invalid_argument');

  const queryReject = await nodeB.call<{ code: string }>(
    `account/redeemLoginTicket?ticket=${created1.json.ticket}`,
    { ticket: created1.json.ticket, issuerId: authorityPrimary.issuerId },
    400,
  );
  assert.equal(queryReject.json.code, 'invalid_argument');
  assert.ok(!queryReject.text.includes(created1.json.ticket), 'Query rejection must not echo ticket');

  // 4) Strict issuer check, forbidden override rejection, and no-implicit-switch BEFORE ticket consumption
  {
    const mismatch = await nodeB.call<{ code: string }>(
      'account/redeemLoginTicket',
      { ticket: created1.json.ticket, issuerId: authorityOther.issuerId, displayName: 'Node-B' },
      403,
    );
    assert.equal(mismatch.json.code, 'issuer_mismatch');
    assert.ok(!mismatch.text.includes(created1.json.ticket), 'Issuer mismatch error must not echo ticket');

    for (const badBody of [
      { ticket: created1.json.ticket, issuerId: authorityPrimary.issuerId, accountId: accountIdOther },
      { ticket: created1.json.ticket, issuerId: authorityPrimary.issuerId, networkId: regOther.json.networkId },
      { ticket: created1.json.ticket, issuerId: authorityPrimary.issuerId, directoryUrl: authorityOther.directoryUrl },
      { ticket: created1.json.ticket, issuerId: authorityPrimary.issuerId, relayUrl: authorityOther.relayUrl },
    ]) {
      const rejected = await nodeB.call<{ code: string }>('account/redeemLoginTicket', badBody, 400);
      assert.equal(rejected.json.code, 'invalid_argument');
      assert.ok(!rejected.text.includes(created1.json.ticket), 'Validation error must not echo ticket');
    }

    // Already signed-in Node A and Node OtherAccount MUST refuse implicit switch (409 already_signed_in)
    const switchSelf = await nodeA.call<{ code: string }>(
      'account/redeemLoginTicket',
      { ticket: created1.json.ticket, issuerId: authorityPrimary.issuerId },
      409,
    );
    assert.equal(switchSelf.json.code, 'already_signed_in');
    assert.ok(!switchSelf.text.includes(created1.json.ticket));

    const switchOther = await nodeOther.call<{ code: string }>(
      'account/redeemLoginTicket',
      { ticket: created1.json.ticket, issuerId: authorityPrimary.issuerId },
      409,
    );
    assert.equal(switchOther.json.code, 'already_signed_in');
    assert.ok(!switchOther.text.includes(created1.json.ticket));

    // Confirm Node OtherAccount stayed on its original account
    const stOther = await nodeOther.call<{ connected: boolean; self?: { accountId: string } }>('status');
    assert.equal(stOther.json.connected, true);
    assert.equal(stOther.json.self?.accountId, accountIdOther);
    results.issuerAndNoSwitchGuards = true;
  }

  // 5) Node B redeems ticket #1 -> pending only (zero resources) -> replay blocked -> A approves -> B claims -> active!
  {
    const redeemB = await nodeB.call<{
      state: string;
      accountId: string;
      networkId: string;
      joinRequest?: { requestId: string };
    }>(
      'account/redeemLoginTicket',
      { ticket: created1.json.ticket, issuerId: created1.json.issuerId, displayName: 'Node-B' },
      200,
    );
    assert.ok(redeemB.headers.get('cache-control')?.includes('no-store'));
    assert.equal(redeemB.json.state, 'pending');
    assert.equal(redeemB.json.accountId, accountIdA);
    assert.equal(redeemB.json.networkId, regA.json.networkId);
    const joinReqIdB = redeemB.json.joinRequest?.requestId;
    assert.ok(joinReqIdB, 'Expected joinRequest.requestId on ticket redemption');

    // Before approval: zero resources, not connected, cannot issue tickets
    const stBPending = await nodeB.call<{ connected: boolean; workspaceReady: boolean; devices: unknown[]; accountState: string }>('status');
    assert.equal(stBPending.json.connected, false);
    assert.equal(stBPending.json.workspaceReady, false);
    assert.deepEqual(stBPending.json.devices, []);
    assert.equal(stBPending.json.accountState, 'pending');
    await nodeB.call('usage/checkpoint', undefined, 503);
    await nodeB.call('account/createLoginTicket', {}, 401);

    // Replay of ticket #1 on Node C MUST fail (single-use) and never echo ticket
    const replayC = await nodeC.call<{ code: string }>(
      'account/redeemLoginTicket',
      { ticket: created1.json.ticket, issuerId: created1.json.issuerId, displayName: 'Node-C-Replay' },
      403,
    );
    assert.equal(replayC.json.code, 'denied');
    assert.ok(!replayC.text.includes(created1.json.ticket), 'Replay error must not echo ticket');
    const stCReplay = await nodeC.call<{ connected: boolean; workspaceReady: boolean }>('status');
    assert.equal(stCReplay.json.connected, false);
    assert.equal(stCReplay.json.workspaceReady, false);
    results.replayBlocked = true;

    // Node A sees pending request, approves it, and Node B claims decision to become active
    const pendingA = await nodeA.call<{ requests: Array<{ requestId: string }> }>('account/pending');
    assert.ok(pendingA.json.requests.some((r) => r.requestId === joinReqIdB));

    const epochA = (await nodeA.call<{ membershipEpoch: number }>('status')).json.membershipEpoch;
    const approveB = await nodeA.call<{ decision: string; membershipEpoch: number }>(
      'account/approve',
      { joinRequestId: joinReqIdB, expectedEpoch: epochA },
      200,
    );
    assert.equal(approveB.json.decision, 'approved');

    const claimB = await nodeB.call<{
      state: string;
      self?: { issuerId: string; accountId: string; networkId: string; deviceId: string };
    }>('account/claimDecision', { joinRequestId: joinReqIdB }, 200);
    assert.equal(claimB.json.state, 'active');
    assert.equal(claimB.json.self?.issuerId, authorityPrimary.issuerId);
    assert.equal(claimB.json.self?.accountId, accountIdA);
    assert.equal(claimB.json.self?.networkId, regA.json.networkId);

    const stBActive = await nodeB.call<{ connected: boolean; workspaceReady: boolean; devices: unknown[] }>('status');
    assert.equal(stBActive.json.connected, true);
    assert.equal(stBActive.json.workspaceReady, true);
    assert.equal(stBActive.json.devices.length, 2);
    await nodeB.call('usage/checkpoint', undefined, 200);
    results.approveFlow = true;
  }

  // 6) Node A issues ticket #2 -> Node C redeems -> Node A rejects -> Node C stays disconnected with zero resources
  {
    const created2 = await nodeA.call<{ ticket: string; expiresAt: number; issuerId: string }>(
      'account/createLoginTicket',
      {},
      200,
    );
    assert.match(created2.json.ticket, HEX64_RE);
    issuedTickets.push(created2.json.ticket);

    // Also issue ticket #3 BEFORE the reject mutation to verify epoch/mutation invalidation on ticket #3
    const created3 = await nodeA.call<{ ticket: string; expiresAt: number; issuerId: string }>(
      'account/createLoginTicket',
      {},
      200,
    );
    assert.match(created3.json.ticket, HEX64_RE);
    issuedTickets.push(created3.json.ticket);

    const redeemC = await nodeC.call<{
      state: string;
      accountId: string;
      networkId: string;
      joinRequest?: { requestId: string };
    }>(
      'account/redeemLoginTicket',
      { ticket: created2.json.ticket, issuerId: created2.json.issuerId, displayName: 'Node-C' },
      200,
    );
    assert.equal(redeemC.json.state, 'pending');
    assert.equal(redeemC.json.accountId, accountIdA);
    assert.equal(redeemC.json.networkId, regA.json.networkId);
    const joinReqIdC = redeemC.json.joinRequest?.requestId;
    assert.ok(joinReqIdC);

    const epochBeforeReject = (await nodeA.call<{ membershipEpoch: number }>('status')).json.membershipEpoch;
    const rejectC = await nodeA.call<{ decision: string }>(
      'account/reject',
      { joinRequestId: joinReqIdC, expectedEpoch: epochBeforeReject },
      200,
    );
    assert.equal(rejectC.json.decision, 'rejected');

    const claimC = await nodeC.call<{ state: string }>('account/claimDecision', { joinRequestId: joinReqIdC }, 200);
    assert.equal(claimC.json.state, 'rejected');

    const stCRejected = await nodeC.call<{ connected: boolean; workspaceReady: boolean; devices: unknown[] }>('status');
    assert.equal(stCRejected.json.connected, false);
    assert.equal(stCRejected.json.workspaceReady, false);
    assert.deepEqual(stCRejected.json.devices, []);
    await nodeC.call('usage/checkpoint', undefined, 503);
    results.rejectFlow = true;

    // Ticket #3 was issued before the reject mutation -> MUST be invalidated!
    const invalidatedAfterMutation = await nodeD.call<{ code: string }>(
      'account/redeemLoginTicket',
      { ticket: created3.json.ticket, issuerId: created3.json.issuerId, displayName: 'Node-D' },
      403,
    );
    assert.equal(invalidatedAfterMutation.json.code, 'denied');
    assert.ok(!invalidatedAfterMutation.text.includes(created3.json.ticket));
    results.invalidatedOnAccountMutation = true;
  }

  // 7) Revoked issuer invalidation: Node B issues a ticket -> Node A revokes Node B -> ticket invalidated
  {
    const createdByB = await nodeB.call<{ ticket: string; expiresAt: number; issuerId: string }>(
      'account/createLoginTicket',
      {},
      200,
    );
    assert.match(createdByB.json.ticket, HEX64_RE);
    issuedTickets.push(createdByB.json.ticket);

    const bDeviceId = (await nodeB.call<{ self?: { deviceId: string } }>('status')).json.self?.deviceId;
    assert.ok(bDeviceId);
    const epochBeforeRevoke = (await nodeA.call<{ membershipEpoch: number }>('status')).json.membershipEpoch;
    await nodeA.call(
      'account/revoke',
      { targetDeviceId: bDeviceId, expectedEpoch: epochBeforeRevoke },
      200,
    );

    const afterRevoke = await nodeD.call<{ code: string }>(
      'account/redeemLoginTicket',
      { ticket: createdByB.json.ticket, issuerId: createdByB.json.issuerId, displayName: 'Node-D' },
      403,
    );
    assert.equal(afterRevoke.json.code, 'denied');
    assert.ok(!afterRevoke.text.includes(createdByB.json.ticket));
    results.invalidatedOnIssuerRevoked = true;
  }

  // 8) Issuer sign-out invalidates previously issued unused tickets
  {
    const created4 = await nodeA.call<{ ticket: string; expiresAt: number; issuerId: string }>(
      'account/createLoginTicket',
      {},
      200,
    );
    assert.match(created4.json.ticket, HEX64_RE);
    issuedTickets.push(created4.json.ticket);

    await nodeA.call('account/signOut', { confirmRecoveryOrTransfer: true }, 200);
    const afterSignOut = await nodeD.call<{ code: string }>(
      'account/redeemLoginTicket',
      { ticket: created4.json.ticket, issuerId: created4.json.issuerId, displayName: 'Node-D' },
      403,
    );
    assert.equal(afterSignOut.json.code, 'denied');
    assert.ok(!afterSignOut.text.includes(created4.json.ticket));
    results.invalidatedOnIssuerSignOut = true;
  }

  // 8) Zero disk persistence & zero log leakage audit across all directories and console output
  {
    const allFiles = await listAllFiles(root);
    assert.ok(allFiles.length > 0, 'Expected persisted workspace files in temp root');
    for (const filePath of allFiles) {
      const content = await readFile(filePath, 'utf8').catch(() => '');
      for (const ticket of issuedTickets) {
        assert.ok(!content.includes(ticket), `Login ticket leaked to disk file: ${filePath}`);
      }
    }
    const joinedConsole = capturedConsoleLines.join('\n');
    for (const ticket of issuedTickets) {
      assert.ok(!joinedConsole.includes(ticket), 'Login ticket leaked to console output');
    }
    results.zeroPersistenceAndLogLeakage = true;
  }

  originalConsole.log(
    JSON.stringify(
      {
        ok: true,
        ticketsVerifiedCount: issuedTickets.length,
        checks: results,
      },
      null,
      2,
    ),
  );
} finally {
  console.log = originalConsole.log;
  console.info = originalConsole.info;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
  while (teardown.length > 0) {
    await teardown.pop()!().catch(() => {});
  }
  await rm(root, { recursive: true, force: true });
}
