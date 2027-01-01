import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';

const dist = process.env.YURI_SWARM_TEST_DIST;
if (dist) {
  const bundle = await readFile(resolve(dist, 'index.mjs'), 'utf8');
  assert.ok(!bundle.includes('.yuri-legacy-migration-v1.json'), 'Gateway bundles the old first-launch importer');
  for (const key of Object.keys(process.env)) {
    if (/^(YURI_)?(TANDEM|FOLIO)_/.test(key)) delete process.env[key];
  }
}
const sdk = dist ? join(dist, 'vendor/tandem/network.mjs') : process.env.YURI_TANDEM_SDK_PATH;
const nativeName = process.platform === 'win32' ? 'tandem_sdk.dll' : process.platform === 'darwin' ? 'libtandem_sdk.dylib' : 'libtandem_sdk.so';
const nativeLibPath = dist ? resolve(dist, 'native', `${process.platform}-${process.arch}`, nativeName) : process.env.YURI_TANDEM_NATIVE_LIB;
assert.ok(sdk && nativeLibPath && (dist || (process.env.YURI_FOLIO_LIB_PATH && process.env.YURI_FOLIO_SDK_PATH)),
  'Set explicit Tandem and Folio SDK and library paths before running the integration suite');
const root = await mkdtemp(join(tmpdir(), 'swarm-accept-'));
const teardown: Array<() => Promise<void>> = [];
const failures: unknown[] = [];
try {
  Object.assign(process.env, {
    HOME: root, XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'), XDG_DATA_HOME: join(root, 'data'),
  });
  const { TandemDirectoryServer } = await import(pathToFileURL(resolve(sdk)).href);
  const authority = await TandemDirectoryServer.start({ allowSelfRegistration: true, host: '127.0.0.1', port: 0, dataDir: join(root, 'authority'), nativeLibPath });
  teardown.push(() => authority.close());
  const isolated = join(root, 'dist-gateway');
  if (dist) {
    // Keep production assets untouched and test startup without any runtime directory overrides.
    await cp(resolve(dist), isolated, { recursive: true, filter: source => source !== resolve(dist, 'node_modules') });
    await symlink(fileURLToPath(new URL('../../web/node_modules', import.meta.url)), join(isolated, 'node_modules'), 'junction');
    const { directoryUrl, relayUrl, issuerId } = authority;
    await writeFile(join(isolated, 'vendor/tandem/profile.json'), JSON.stringify({ directoryUrl, relayUrl, issuerId }));
  } else {
    Object.assign(process.env, { YURI_TANDEM_DIRECTORY_URL: authority.directoryUrl,
      YURI_TANDEM_RELAY_URL: authority.relayUrl, YURI_TANDEM_ISSUER_ID: authority.issuerId });
  }
  const { startGatewayServer }: typeof import('../src/server.ts') = dist
    ? await import(pathToFileURL(join(isolated, 'index.mjs')).href)
    : await import('../src/server.ts');
  let updateExecutions = 0;
  async function open(name: string) {
    if (name === 'B') {
      await mkdir(join(root, name), { recursive: true });
      await writeFile(join(root, name, 'host-update-state.json'), JSON.stringify({ channel: 'stable', operation: {
        id: 'interrupted', version: '1.1.0', channel: 'stable', status: 'failed', updatedAt: Date.now(),
      } }));
    }
    const gateway = await startGatewayServer({ host: '127.0.0.1', port: 0, runtime: 'test', dataDir: join(root, name),
      ...(name === 'B' ? { hostUpdateAdapter: {
        host: 'cli' as const, supported: true, currentVersion: () => '1.0.0',
        inspect: async () => ({ version: '1.1.0', kind: 'cli' }),
        execute: async () => { updateExecutions++; },
      }, remoteHostsAdapter: { listHosts: () => [
        { id: 'old-pair', name: 'Paired', source: 'relay' }, { id: 'dev-ssh', name: 'Dev', source: 'ssh' },
      ] } } : {}),
      attachSignals: false, opencodeMode: 'builtin', opencodeWorkspaceDir: root, messageQueueDispatchIntervalMs: 0 });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      await gateway.stop();
    };
    teardown.push(stop);
    const token = await gateway.ensureDesktopLocalClientToken();
    if (name === 'B') {
      for (const endpoint of ['tasks/local', 'tasks/command']) {
        const denied = await fetch(`http://127.0.0.1:${gateway.getPort()}/api/yuri/swarm/${endpoint}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"tasks":[]}',
        });
        assert.ok([401, 403].includes(denied.status), `Unauthenticated ${endpoint} returned ${denied.status}`);
        await denied.body?.cancel();
      }
    }
    async function call(path: string, input?: unknown, expected = 200) {
      const endpoint = path.startsWith('/api/') ? path : `/api/yuri/swarm/${path}`;
      const response = await fetch(`http://127.0.0.1:${gateway.getPort()}${endpoint}`, {
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
        method: input === undefined ? 'GET' : path === 'permissions' ? 'PATCH' : path === 'sync/policy' ? 'PUT' : 'POST',
      });
      const result = await response.json();
      assert.equal(response.status, expected, `${name} ${path} HTTP ${response.status}`);
      return result;
    }
    const status = await call('status');
    assert.ok(status.available, `Tandem unavailable: ${status.reason}`);
    return { call, stop };
  }
  const a = await open('A');
  const b = await open('B');
  const c = await open('C');
  let d = await open('D');
  const e = await open('E');
  const x = await open('X');
  for (const [node, label] of [[a, 'Alpha'], [b, 'Beta']] as const) {
    await node.call('/api/projects', { path: await mkdtemp(join(root, label)), label });
  }
  const accountId = `qa-${randomUUID()}`;
  const registered = await a.call('account/register', { accountId, displayName: 'A' });
  assert.ok(registered.accountRecoveryKey);
  assert.equal((await a.call('status')).workspaceReady, true);
  const localInstance = JSON.parse(await readFile(join(root, 'A', 'swarm/network/instance.json'), 'utf8'));
  assert.equal(registered.self.instanceId, localInstance.instanceId);
  await a.call('migration/status', undefined, 404);
  await a.call('migration/inventory', {}, 404);
  await a.call('migration/gate', undefined, 404);
  const files = await readdir(join(root, 'A'), { recursive: true });
  assert.deepEqual(files.filter(file => /swarm-migration[.-]/.test(file)), []);
  for (const endpoint of ['services', 'traffic', 'sync/status', 'config/status', 'provider/status', 'automation/status', 'desktop/status']) {
    await a.call(endpoint);
  }
  console.log('A registered, local replica opened');
  await x.call('account/register', { accountId: `other-${randomUUID()}`, displayName: 'X' });
  for (const [name, original] of [['B', b], ['C', c], ['D', d], ['E', e]] as const) {
    let device = original;
    const { ticket, issuerId } = await a.call('account/createLoginTicket', {});
    const join = await device.call('account/redeemLoginTicket', { ticket, issuerId, displayName: name });
    assert.equal(join.state, 'pending');
    await device.call('usage/checkpoint', undefined, 503);
    const joinRequestId = join.joinRequest.requestId;
    const pending = await a.call('account/pending');
    assert.ok(pending.requests.some((entry: { requestId: string }) => entry.requestId === joinRequestId));
    if (name === 'D') {
      await device.stop();
      d = await open('D');
      device = d;
      assert.ok((await d.call('status')).pendingJoinRequestId === joinRequestId, 'Pending join lost on restart');
    }
    await a.call('account/approve', { joinRequestId, expectedEpoch: (await a.call('status')).membershipEpoch });
    if (name === 'B' || name === 'D') {
      const deadline = Date.now() + 15000;
      // No settings controller or explicit claim is running on the applicant.
      while (!(await device.call('status')).workspaceReady) {
        assert.ok(Date.now() < deadline, `${name} did not activate in the background`);
        await delay(300);
      }
      assert.ok(!(await device.call('status')).pendingJoinRequestId);
      console.log(`${name} claimed approval without settings${name === 'D' ? ' after restart' : ''}`);
    } else {
      await device.call('account/claimDecision', { joinRequestId });
    }
    assert.equal((await device.call('status')).workspaceReady, true);
    if (name === 'B') {
      const deadline = Date.now() + 20000;
      for (;;) {
        const status = await device.call('status');
        if (status.mirrorReady) break;
        assert.ok(Date.now() < deadline, 'B did not publish a mirror after approval');
        await delay(100);
      }
      for (const node of [b, a]) {
        const page = await node.call('catalog/page', { collection: 'projects' });
        assert.equal(page.complete, true);
        assert.deepEqual(page.data.items.map((p: { name: string }) => p.name).sort(), ['Alpha', 'Beta']);
      }
      assert.equal((await b.call('sync/status')).mirrorReady, true);
      const approvedId = (await b.call('status')).self.deviceId;
      const onApprover = (await a.call('status')).devices.find((row: { deviceId: string }) => row.deviceId === approvedId);
      assert.equal(onApprover?.mirrorReady, true);
      console.log('Both pre-existing projects available when B first serves the catalog');
    }
    console.log(`${name} approved and activated`);
  }
  const devices = [a, b, c];
  const members = await Promise.all(devices.map(d => d.call('status')));
  assert.equal(members[0].devices.length, 5);
  assert.equal(new Set(members[0].devices.map((device: { deviceId: string }) => device.deviceId)).size, 5);
  const other = await x.call('status');
  assert.equal(other.devices.some((d: { deviceId: string }) => d.deviceId === registered.self.deviceId), false);
  for (const [i, device] of devices.entries()) {
    const allow = (deviceId: string, expected = 200) => device.call('permissions', {
      deviceId, access: 'off', allowedServices: ['folio', 'usage'], expectedRevision: 0,
    }, expected);
    await allow(other.self.deviceId, 403);
    for (const [j, member] of members.entries()) if (i !== j) await allow(member.self.deviceId);
  }
  await a.stop();
  const fleet = async () => {
    const { run } = await b.call('/api/yuri/scripts/run?wait=1', { source: 'return await yuri.fleet.list();' });
    assert.equal(run.status, 'success');
    assert.equal(run.result.hubId, members[1].self.instanceId);
    return run.result.hosts.map((host: { id: string }) => host.id).sort();
  };
  assert.deepEqual(await fleet(), []);
  const peer = (await d.call('status')).self;
  const setAccess = (access: string, expectedRevision: number) => d.call('permissions', {
    deviceId: members[1].self.deviceId, access, allowedServices: [], expectedRevision,
  });
  await setAccess('read-only', 0);
  assert.deepEqual(await fleet(), [`swarm:${peer.deviceId}`]);
  const proof = randomUUID();
  const file = { host: `swarm:${peer.deviceId}`, cwd: join(root, 'D'), path: 'fleet-check.txt' };
  await writeFile(join(file.cwd, file.path), proof);
  const readPeer = async () => {
    const { run } = await b.call('/api/yuri/scripts/run?wait=1', {
      source: `try { return (await yuri.fleet.read(${JSON.stringify(file)})).text; } catch { return null; }`,
    });
    assert.equal(run.status, 'success');
    return run.result;
  };
  assert.equal(await readPeer(), null);
  await setAccess('full', 1);
  assert.equal(await readPeer(), proof);
  await setAccess('off', 2);
  assert.equal(await readPeer(), null);
  const updates = async () => (await b.call('nodes/check', { targets: [peer, { ...peer, instanceId: 'retired' }] })).nodes.map((r: {state: string}) => r.state);
  assert.deepEqual(await updates(), ['denied', 'offline']);
  await d.call('permissions', { deviceId: members[1].self.deviceId, access: 'off', allowedServices: ['node-update'], expectedRevision: 3 });
  assert.deepEqual(await updates(), ['unsupported', 'offline']);
  await setAccess('off', 4);
  assert.deepEqual(await updates(), ['denied', 'offline']);
  assert.deepEqual(await fleet(), []);
  console.log('Fleet script sees only authorized Tandem devices after first node exit');
  console.log('X isolated, A stopped');
  const id = { requestId: randomUUID(), attemptId: 'one' };
  await b.call('usage/calls/begin', { ...id, provider: 'synthetic', model: 'test' });
  await b.call('usage/calls/settle', { ...id, status: 'settled', costMicros: 100 });
  assert.ok((await b.call('usage/checkpoint')).ledgerSet.includes(members[1].self.instanceId));
  if (process.env.MANUAL_SYNC) for (const device of [b,c]) {
    const status = await device.call('status');
    assert.ok(!status.devices.find((d: { deviceId: string }) => d.deviceId === registered.self.deviceId)?.services.includes('folio'));
    const exchange = await device.call('sync/trigger', { scope: 'usage' });
    assert.equal(exchange.peersSucceeded, 1);
    assert.equal(exchange.gaps, 0);
  }
  const deadline = Date.now() + 16000;
  while (!(await c.call('usage/checkpoint')).ledgerSet.includes(members[1].self.instanceId)) {
    assert.ok(Date.now() < deadline, 'C has not received B ledger after A exited');
    await delay(250);
  }
  assert.equal((await x.call('usage/checkpoint')).ledgerSet.length, 0);
  for (const restricted of [d, e]) {
    assert.equal((await restricted.call('status')).connected, true);
    assert.equal((await restricted.call('sync/trigger', { scope: 'usage' })).peersSucceeded, 0);
    assert.equal((await restricted.call('usage/checkpoint')).ledgerSet.length, 0);
  }
  console.log('B to C replication verified, X isolated');
  assert.equal((await c.call('usage/summary')).totals.costMicros, 100);
  await b.call('usage/calls/settle', { ...id, status: 'settled', costMicros: 100 });
  const patch = async (value: string) => b.call('config/patch', {
    scope: 'shared', operationId: randomUUID(), baseRevision: (await b.call('config')).desiredRevision,
    changes: { preferences: { testKey: value } },
  });
  const readPreference = async (device: typeof b) => (await device.call('config')).config.preferences.testKey;
  await patch('one');
  await b.call('sync/trigger', {});
  assert.equal(await readPreference(c), undefined);
  const grantConfig = (source: typeof b, peer: string, expectedRevision: number, enabled: boolean) => source.call('permissions', {
    deviceId: peer, expectedRevision, access: 'off', allowedServices: ['usage','folio', ...(enabled ? ['config'] : [])],
  });
  await grantConfig(b, members[2].self.deviceId, 1, true);
  await grantConfig(c, members[1].self.deviceId, 1, true);
  const verifyPreference = async (value: string) => {
    const deadline = Date.now()+12000;
    while ((await readPreference(c)) !== value) {
      assert.ok(Date.now() < deadline, 'config replication deadline exceeded');
      await delay(200);
    }
  };
  await verifyPreference('one');
  await c.call('sync/policy', { paused: true });
  await c.call('sync/trigger', {}, 409);
  await patch('two');
  await b.call('sync/trigger', {});
  assert.equal(await readPreference(c), 'one');
  await c.call('sync/policy', { paused: false });
  await verifyPreference('two');
  const secretRef = 'provider/grantqa';
  const ephemeral = randomUUID();
  await b.call('config/patch', { scope: 'shared', operationId: randomUUID(), changes: {
    providers: { grantqa: { baseURL: 'http://127.0.0.1:1', apiKey: { secretRef } } },
  } });
  await b.call('config/secrets', { secretRef, providerId: 'grantqa', value: ephemeral });
  const grantDeadline = Date.now() + 12000;
  while (!(await c.call('config')).config.providers.grantqa) {
    assert.ok(Date.now() < grantDeadline, 'Provider declaration did not synchronize');
    await delay(200);
  }
  const hasSecret = async (device: typeof b) => {
    const metadata = await device.call('config/secrets');
    assert.ok(!JSON.stringify(metadata).includes(ephemeral));
    return metadata.secrets.some((entry: { secretRef: string }) => entry.secretRef === secretRef);
  };
  assert.equal(await hasSecret(c), false);
  const grant = { secretRef, deviceId: members[2].self.deviceId };
  const approval = await b.call('config/secrets/grants', grant);
  assert.equal(approval.grant.delivered, true);
  assert.equal(await hasSecret(c), true);
  assert.equal(await hasSecret(d), false);
  assert.ok(!JSON.stringify(await c.call('config')).includes(ephemeral));
  await b.call('config/secrets/grants', { ...grant, action: 'revoke' });
  assert.equal(await hasSecret(c), false);
  console.log('Provider declaration shared, credential selectively delivered and revoked');
  await grantConfig(c, members[1].self.deviceId, 2, false);
  await patch('three');
  await b.call('sync/trigger', {});
  assert.equal(await readPreference(c), 'two');
  assert.equal(await readPreference(x), undefined);
  assert.equal((await c.call('usage/summary')).totals.costMicros, 100);
  console.log('Config isolation, initial catch-up, pause/resume, revocation and duplicate settlement verified');
  const memoryId = randomUUID();
  const search = async (node: typeof b) => (await node.call(`automation/knowledge/search?q=${memoryId}`)).count;
  await b.call('automation/knowledge/mutate', {
    entityType: 'memory', id: memoryId, operationId: randomUUID(), expectedRevision: 0, origin: 'human',
    patch: { scope: 'account', kind: 'fact', body: `Synthetic ${memoryId}` },
  });
  assert.equal(await search(b), 1);
  await b.call('sync/trigger', {});
  assert.equal(await search(c), 0);
  const allowCatalog = (node: typeof b, peer: string, expectedRevision: number) => node.call('permissions', {
    deviceId: peer, expectedRevision, access: 'off', allowedServices: ['usage','folio','catalog','knowledge','worker'],
  });
  await allowCatalog(b, members[2].self.deviceId, 2);
  await allowCatalog(c, members[1].self.deviceId, 3);
  const taskId = `client-update:${randomUUID()}`;
  const localDownload = { id: taskId, kind: 'client-update', state: 'running', sourceInstance: 'local',
    revision: Date.now(), updatedAt: Date.now(), actions: [], progress: { completed: 42, total: 100, unit: 'percent' } };
  await b.call('tasks/local', { tasks: [{ ...localDownload, sourceInstance: members[2].self.instanceId }] }, 403);
  const pushed = await b.call('tasks/local', { tasks: [{ ...localDownload, detail: { sessionTitle: 'private-test-title' } }] });
  assert.equal(pushed.accepted, true);
  const readDownload = async (node: typeof b) => {
    const snapshot = await node.call('tasks');
    assert.ok(Array.isArray(snapshot.tasks));
    return snapshot.tasks.find((task: { id: string }) => task.id === taskId);
  };
  assert.equal((await readDownload(b))?.sourceInstance, members[1].self.instanceId);
  assert.equal(await readDownload(x), undefined);
  const downloadDeadline = Date.now() + 12000;
  for (;;) {
    const observed = await readDownload(c);
    if (observed?.state === 'running') {
      assert.equal(observed.sourceInstance, members[1].self.instanceId);
      assert.deepEqual(observed.progress, localDownload.progress);
      assert.equal(JSON.stringify(observed).includes('private-test-title'), false);
      break;
    }
    assert.ok(Date.now() < downloadDeadline, 'Authorized peer did not receive the live download');
    await delay(200);
  }
  await b.call('tasks/local', { tasks: [] });
  assert.equal(await readDownload(b), undefined);
  console.log('Task source binding, live progress, redaction and account isolation verified');
  const retryId = 'host-update:1.1.0';
  const retryCommand = { id: retryId, action: 'retry', sourceInstance: members[1].self.instanceId,
    commandId: randomUUID(), revision: 1 };
  await c.call('tasks/command', retryCommand, 403);
  await b.call('permissions', { deviceId: members[2].self.deviceId, expectedRevision: 3, access: 'off',
    allowedServices: ['usage', 'folio', 'catalog', 'knowledge', 'worker', 'node-update'] });
  const updateDeadline = Date.now() + 12000;
  for (;;) {
    const observed = (await c.call('tasks')).tasks.find((task: {id: string}) => task.id === retryId);
    if (observed?.actions.includes('retry')) {
      retryCommand.revision = observed.revision;
      break;
    }
    assert.ok(Date.now() < updateDeadline, 'Authorized retry missing');
    await delay(200);
  }
  assert.equal((await c.call('tasks/command', retryCommand)).accepted, true);
  assert.equal((await c.call('tasks/command', retryCommand)).accepted, true);
  await delay(700);
  assert.equal(updateExecutions, 1);
  await allowCatalog(b, members[2].self.deviceId, 4);
  await c.call('tasks/command', retryCommand, 403);
  console.log('Remote Host retry authorized at the source, duplicate receipt replayed once, revocation enforced');
  const waitForMemory = async (node: typeof b, count: number) => {
    const deadline = Date.now() + 12000;
    while (await search(node) !== count) {
      assert.ok(Date.now() < deadline, `Expected ${count} memory matches`);
      await delay(200);
    }
  };
  await waitForMemory(c, 1);
  const graph = (node: typeof b) => node.call(`automation/knowledge/graph?q=${memoryId}`);
  assert.equal((await graph(c)).items[0]?.id, memoryId);
  assert.equal((await graph(x)).total, 0);
  const policy = 'automation/knowledge/policy';
  const checkPolicy = async (node: typeof b, enabled: boolean) => {
    const deadline = Date.now() + 12000;
    for (;;) {
      const value = await node.call(policy);
      if (value.configured && value.enabled === enabled) break;
      assert.ok(Date.now() < deadline, 'Memory policy did not converge');
      await delay(200);
    }
  };
  assert.deepEqual(await b.call(policy), { enabled: false, configured: false });
  const setup = { requestId: randomUUID(), days: 0, selected: null };
  const initialize = 'automation/knowledge/initialize';
  assert.equal((await b.call(initialize, setup)).enabled, true);
  assert.equal((await b.call(initialize, setup)).configured, true);
  assert.deepEqual((await b.call('automation/knowledge/backfills')).batches, []);
  await checkPolicy(c, true);
  await b.call(policy, { enabled: false });
  await checkPolicy(c, false);
  assert.equal((await c.call(`automation/knowledge/timeline?type=all&q=${memoryId}`)).total, 1);
  assert.deepEqual(await x.call(policy), { enabled: false, configured: false });
  await c.call(policy, { enabled: true });
  await checkPolicy(b, true);
  console.log('Shared automatic memory policy, retained timeline and account isolation verified');
  assert.equal(await search(x), 0);
  await c.call(`automation/knowledge/memory/${memoryId}/forget`, { operationId: randomUUID() });
  await waitForMemory(b, 0);
  const forgottenGraph = await graph(b);
  assert.equal(forgottenGraph.total, 0);
  assert.deepEqual(forgottenGraph.terms, []);
  assert.deepEqual(forgottenGraph.edges, []);
  console.log('Memory graph follows replica grants, account boundaries and remote forgetting');
  console.log('Knowledge permission, catch-up and remote forgetting verified');
  const trigger = { taskId: randomUUID(), scheduleRevision: 'v1', scheduledInstant: new Date().toISOString(),
    authorityInstanceId: members[1].self.instanceId };
  const attempts = await Promise.all([c, b, b, c, b, c].map(node => node.call('automation/triggers/scheduled', trigger)));
  assert.equal(attempts.filter(result => result.accepted).length, 1);
  assert.equal(attempts.filter(result => result.deduplicated).length, 5);
  assert.ok(attempts.every(result => result.record?.acceptedByInstanceId === trigger.authorityInstanceId));
  const scope = `swarm.automation.schedule.${registered.networkId}`;
  const scheduleSync = await b.call('sync/trigger', { scope });
  assert.equal(scheduleSync.peersSucceeded, 1, 'schedule ledger must reach authorized peer');
  const repeated = await c.call('automation/triggers/scheduled', trigger);
  assert.equal(repeated.accepted, false);
  assert.equal(repeated.record.acceptedByInstanceId, members[1].self.instanceId);
  console.log('Scheduled trigger receipt preserved across devices');
  const publish = (n: number) => b.call('catalog/mutate', { action: 'registerSession', projectId: 'test-project',
    workspaceRef: '/synthetic/worktree', nativeSessionId: `ses_test_${n}`, title: `Test ${n}`, activityUpdatedAt: n + 1,
    body: 'PRIVATE_BODY_CHECK', attachment: 'PRIVATE_ATTACHMENT_CHECK' });
  for (let i = 0; i < 21; ++i) await publish(i);
  await publish(20);
  const catalog = (node: typeof b) => node.call('catalog/page', { collection: 'sessions', limit: 40 });
  assert.equal((await catalog(b)).data.items.length, 21);
  const until = Date.now() + 12000;
  let page = await catalog(c);
  while (page.data.items.length !== 21) {
    assert.ok(Date.now() < until, `C has ${page.data.items.length} of 21 sessions`);
    await delay(200);
    page = await catalog(c);
  }
  assert.ok(!/PRIVATE_|synthetic\/worktree/.test(JSON.stringify(page)));
  assert.ok(page.data.items.every((item: { sourceDeviceName?: string; writer: { deviceId: string } }) =>
    item.sourceDeviceName && item.writer.deviceId === members[1].self.deviceId));
  assert.equal((await catalog(x)).data.items.length, 0);
  const head = await c.call('catalog/page', { collection: 'sessions', limit: 20 });
  assert.equal(head.data.items.length, 20);
  assert.ok(head.data.nextAnchor);
  const tail = await c.call('catalog/page', { collection: 'sessions', limit: 20, afterAnchor: head.data.nextAnchor });
  assert.equal(tail.data.items.length, 1);
  const source = tail.data.items[0];
  const matterId = randomUUID();
  await b.call('automation/knowledge/mutate', {
    entityType: 'matter', id: matterId, operationId: randomUUID(), expectedRevision: 0, origin: 'human',
    patch: { projectId: source.projectId, title: 'Linked item', links: [{ sid: 'ses_test_0', catalogSid: source.sid, catalogProjectId: source.projectId, turnId: 't1' }] },
  });
  await b.call('sync/trigger', { scope: `swarm.knowledge.matter.${source.projectId}` });
  const linked = await c.call(`automation/knowledge/matter/${matterId}`);
  const lookup = await c.call('catalog/lookup', { sid: linked.record.links[0].catalogSid });
  assert.equal(lookup.data.session.sid, source.sid);
  assert.equal(lookup.data.session.writer.deviceId, members[1].self.deviceId);
  assert.equal(lookup.data.local, undefined);
  assert.equal((await b.call('catalog/lookup', { sid: source.sid })).data.local.id, 'ses_test_0');
  console.log('Linked matter resolved to its authoring node outside the first session page');
  await c.stop();
  const restored = await open('C');
  assert.deepEqual((await restored.call('status')).self, members[2].self);
  assert.equal((await catalog(restored)).data.items.length, 21);
  console.log('21 sessions, duplicate registration, source identity, metadata-only exchange and restart verified');
  let count = 0;
  let code = 200;
  const endpoint = createServer((req, res) => {
    if (req.url === '/health') return res.writeHead(code).end();
    if (req.url === '/models') {
      count++;
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'model-qa' }] }));
    }
    res.writeHead(404).end();
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  teardown.push(() => new Promise<void>(done => { endpoint.close(() => done()); endpoint.closeAllConnections(); }));
  const address = endpoint.address();
  assert.ok(address && typeof address !== 'string');
  const baseURL = `http://127.0.0.1:${address.port}`;
  await b.call('config/patch', { scope: 'shared', operationId: randomUUID(),
    changes: { providers: { localqa: { baseURL, probePath: '/health' } } } });
  for (const status of [401,429,503,200]) {
    code = status;
    const result = await b.call('provider/probe', { providerId: 'localqa', force: true });
    const health = result.provider.localHealth;
    assert.equal(health.level, status === 200 ? 'healthy' : status === 503 ? 'degraded' : 'unavailable');
    assert.equal(health.eligible, status >= 500 || status === 200);
    console.log('probe', status, health.level);
  }
  const models = await b.call('/api/small-model/custom-models', { baseURL, swarmProviderID: 'localqa' });
  assert.deepEqual(models.models, ['model-qa']);
  assert.equal(count, 1);
  console.log('Real local provider request delivered once');
  const statusB = await b.call('status');
  await b.call('account/revoke', {
    targetDeviceId: (await e.call('status')).self.deviceId, expectedEpoch: statusB.membershipEpoch,
  });
  const revokeDeadline = Date.now() + 8000;
  while ((await e.call('status')).workspaceReady) {
    assert.ok(Date.now() < revokeDeadline, 'Revoked workspace still active');
    await delay(100);
  }
  await e.call('usage/checkpoint', undefined, 503);
  assert.equal((await b.call('status')).devices.length, 4);
  await restored.call('account/signOut', { confirmRecoveryOrTransfer: true });
  await restored.call('catalog/page', { collection: 'sessions' }, 503);
  await restored.call('account/register', { accountId: `fresh-${randomUUID()}` });
  assert.equal((await catalog(restored)).data.items.length, 0);
  assert.equal((await restored.call('usage/checkpoint')).ledgerSet.length, 0);
  assert.equal(await readPreference(restored), undefined);
  assert.equal((await catalog(b)).data.items.length, 21);
  console.log('Revocation after first node exit and account switch isolation verified');
  await b.call('account/signOut', { confirmRecoveryOrTransfer: true });
  const standalone = await b.call('/api/yuri/scripts/run?wait=1', { source: 'return await yuri.fleet.list();' });
  assert.equal(standalone.run.status, 'success');
  assert.deepEqual(standalone.run.result.hosts.map((host: { id: string }) => host.id), []);
  console.log('Sign-out does not restore SSH or old pairings');
} catch (error) {
  failures.push(error);
} finally {
  for (const stop of teardown.reverse()) {
    try { await stop(); } catch (error) { failures.push(error); }
  }
  await rm(root, { recursive: true, force: true });
}
if (failures.length) throw new AggregateError(failures, 'Swarm acceptance failed');
