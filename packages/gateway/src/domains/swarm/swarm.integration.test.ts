import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { startGatewayServer, type GatewayServerController } from '../../server.ts';
import { ensurePersistentInstanceId } from './network/index.ts';

let gateway: GatewayServerController | undefined;
let dataDir: string;

async function start() {
  dataDir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-'));
  gateway = await startGatewayServer({
    host: '127.0.0.1', port: 0, dataDir, runtime: 'test', opencodeMode: 'builtin',
    opencodeWorkspaceDir: dataDir, attachSignals: false, messageQueueDispatchIntervalMs: 0,
  });
  return { gateway, base: `http://127.0.0.1:${gateway.getPort()}/api/yuri/swarm` };
}

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

it('reports a fresh installation as disconnected without requiring any peer or external runtime', async () => {
  const { base } = await start();
  const response = await fetch(`${base}/status`);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toMatchObject({ available: expect.any(Boolean), connected: false, devices: [] });
  expect((await fetch(`${base}/usage/checkpoint`)).status).toBe(503);
  expect((await fetch(`${base}/account/register`, { method: 'POST', body: '{}' })).status).toBe(415);
  expect((await fetch(`${base}/account/createLoginTicket`, { method: 'POST', body: '{}' })).status).toBe(415);
  expect((await fetch(`${base}/account/redeemLoginTicket`, { method: 'POST', body: '{}' })).status).toBe(415);
  expect((await fetch(`${base}/permissions`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(503);
});

it('never promotes a paired client, mobile client, or the old relay to an account owner', async () => {
  const { gateway, base } = await start();
  const paired = await gateway.auth.clients.createClient({ clientKind: 'desktop', authMethod: 'pairing' });
  const mobile = await gateway.auth.clients.createClient({ clientKind: 'mobile', authMethod: 'password' });
  const local = await gateway.ensureDesktopLocalClientToken();
  for (const headers of [
    new Headers({ authorization: `Bearer ${paired.token}` }),
    new Headers({ authorization: `Bearer ${mobile.token}` }),
    new Headers({ 'x-yuri-relay-connection': 'legacy' }),
    new Headers({ authorization: 'Bearer invalid' }),
  ]) {
    expect((await fetch(`${base}/status`, { headers })).status).toBe(403);
    expect((await fetch(`${base}/account/approve`, { method: 'POST', headers })).status).toBe(403);
    expect((await fetch(`${base}/account/createLoginTicket`, { method: 'POST', headers: new Headers([...headers.entries(), ['content-type', 'application/json']]), body: '{}' })).status).toBe(403);
    expect((await fetch(`${base}/account/redeemLoginTicket`, { method: 'POST', headers: new Headers([...headers.entries(), ['content-type', 'application/json']]), body: JSON.stringify({ ticket: 'a'.repeat(64), issuerId: 'b'.repeat(64) }) })).status).toBe(403);
  }
  expect((await fetch(`${base}/status`, { headers: { authorization: `Bearer ${local}` } })).status).toBe(200);
});

it('keeps a production Gateway launch out of the native OpenCode configuration directory', async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-isolation-'));
  const config = path.join(dataDir, 'opencode');
  await mkdir(config);
  const original = '// native client\n{}\n';
  await writeFile(path.join(config, 'opencode.jsonc'), original);
  const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../server.ts');
  const child = `import { startGatewayServer } from ${JSON.stringify(entry)};
    const gateway = await startGatewayServer({host:'127.0.0.1',port:0,runtime:'desktop',
      opencodeMode:'builtin',dataDir:process.env.YURI_DATA_DIR,opencodeWorkspaceDir:process.cwd(),
      devMode:false,listen:false,attachSignals:false});
    await gateway.stop();`;
  execFileSync('bun', ['-e', child], {
    cwd: dataDir, timeout: 15_000,
    env: { PATH: process.env.PATH, HOME: dataDir, NODE_ENV: 'production', OPENCODE_CONFIG_DIR: config,
      YURI_DATA_DIR: path.join(dataDir, 'host'), YURI_DISABLE_LEGACY_MIGRATION: '1' },
  });
  expect(await readdir(config)).toEqual(['opencode.jsonc']);
  expect(await readFile(path.join(config, 'opencode.jsonc'), 'utf8')).toBe(original);
  for (const name of ['yuri', 'change-yuri']) {
    const file = path.join(dataDir, 'host', 'runtime', 'opencode', 'skills', name, 'SKILL.md');
    expect(await readFile(file, 'utf8')).toContain(`name: ${name}`);
  }
}, 20_000);

it('does not create or depend on swarm migration gate/db files and keeps local, SSH, pairing, and push endpoints active', async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-clean-'));
  // Seed a stale migration gate file to prove Gateway completely ignores it (no migration gating).
  const staleGatePath = path.join(dataDir, 'swarm-migration-gate.json');
  await writeFile(
    staleGatePath,
    JSON.stringify({
      version: 1,
      manualHostSwitchDisabled: true,
      legacyNetworkRetired: true,
      services: {
        catalog: { managed: true, readPath: 'swarm', writePath: 'swarm', confirmedGeneration: 3, entryMode: 'official', updatedAt: 1 },
      },
      updatedAt: 1,
    }),
  );

  gateway = await startGatewayServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    runtime: 'test',
    opencodeMode: 'builtin',
    opencodeWorkspaceDir: dataDir,
    attachSignals: false,
    messageQueueDispatchIntervalMs: 0,
    remoteHostsAdapter: {
      listHosts: () => [
        { id: 'ssh-clean', name: 'SSH Box', source: 'ssh', baseUrl: 'http://127.0.0.1:1', token: 'ssh-tok' },
        { id: 'relay-clean', name: 'Relay Box', source: 'relay', baseUrl: 'http://127.0.0.1:1', token: 'relay-tok' },
      ],
    },
  });
  const origin = `http://127.0.0.1:${gateway.getPort()}`;
  const localToken = await gateway.ensureDesktopLocalClientToken();
  const paired = await gateway.auth.clients.createClient({
    label: 'Paired Phone',
    clientKind: 'mobile',
    authMethod: 'pairing',
    usesRelay: true,
  });

  // 1) Stale swarm-migration-gate.json has ZERO effect: paired/relay, manual host, pairing redeem, SSH, and Push are NOT 410-gated.
  expect((await fetch(`${origin}/api/projects`, { headers: { authorization: `Bearer ${paired.token}`, 'x-yuri-relay-connection': 'r1' } })).status).toBe(200);
  expect((await fetch(`${origin}/api/hosts/relay-clean/projects`, { headers: { authorization: `Bearer ${localToken}` } })).status).toBe(200);
  expect((await fetch(`${origin}/api/hosts/ssh-clean/projects`, { headers: { authorization: `Bearer ${localToken}` } })).status).toBe(200);
  expect((await fetch(`${origin}/api/push/vapid-public-key`, { headers: { authorization: `Bearer ${localToken}` } })).status).toBe(200);
  expect((await fetch(`${origin}/api/client-auth/pairing/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).not.toBe(410);

  // 2) Migration gate shortcut route is removed (falls through to disconnected workspace 503, not 200 gate snapshot).
  expect((await fetch(`${origin}/api/yuri/swarm/migration/gate`, { headers: { authorization: `Bearer ${localToken}` } })).status).toBe(503);

  // 3) A brand-new dataDir never creates swarm-migration-gate.json or swarm-migration.sqlite.
  await gateway.stop();
  gateway = undefined;
  const freshDir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-fresh-'));
  try {
    gateway = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: freshDir,
      runtime: 'test',
      opencodeMode: 'builtin',
      opencodeWorkspaceDir: freshDir,
      attachSignals: false,
      messageQueueDispatchIntervalMs: 0,
    });
    const entries = await readdir(freshDir);
    expect(entries).not.toContain('swarm-migration-gate.json');
    expect(entries).not.toContain('swarm-migration.sqlite');
  } finally {
    await gateway?.stop();
    gateway = undefined;
    await rm(freshDir, { recursive: true, force: true });
  }
});

it('persists an independent Swarm instanceId under swarm/network/instance.json decoupled from remote_hub_identity across restarts', async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-identity-'));
  const startServer = () =>
    startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      runtime: 'test',
      opencodeMode: 'builtin',
      opencodeWorkspaceDir: dataDir,
      attachSignals: false,
      messageQueueDispatchIntervalMs: 0,
    });

  gateway = await startServer();
  let origin = `http://127.0.0.1:${gateway.getPort()}`;
  let localToken = await gateway.ensureDesktopLocalClientToken();
  // Wait for swarm accounts.ready() via GET /api/yuri/swarm/status
  const statusRes = await fetch(`${origin}/api/yuri/swarm/status`, { headers: { authorization: `Bearer ${localToken}` } });
  expect(statusRes.status).toBe(200);
  const statusJson = (await statusRes.json()) as { available: boolean };
  const hostsJson = (await (await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${localToken}` } })).json()) as {
    hubId: string;
  };
  const instanceMetaPath = path.join(dataDir, 'swarm', 'network', 'instance.json');
  const firstInstanceId = statusJson.available
    ? (JSON.parse(await readFile(instanceMetaPath, 'utf8')) as { instanceId: string }).instanceId
    : await ensurePersistentInstanceId(dataDir, 'yuri');
  const firstMeta = JSON.parse(await readFile(instanceMetaPath, 'utf8')) as { instanceId: string; appId: string };
  expect(firstMeta.appId).toBe('yuri');
  expect(firstMeta.instanceId).toBe(firstInstanceId);
  expect(firstMeta.instanceId).toMatch(/^inst_[a-f0-9]{32}$/);
  expect(firstMeta.instanceId).not.toBe(hostsJson.hubId);

  // Restart with same dataDir: persisted Swarm instanceId stays identical and independent from remote_hub_identity
  await gateway.stop();
  gateway = await startServer();
  origin = `http://127.0.0.1:${gateway.getPort()}`;
  localToken = await gateway.ensureDesktopLocalClientToken();
  expect((await fetch(`${origin}/api/yuri/swarm/status`, { headers: { authorization: `Bearer ${localToken}` } })).status).toBe(200);
  const secondMeta = JSON.parse(await readFile(instanceMetaPath, 'utf8')) as { instanceId: string };
  expect(secondMeta.instanceId).toBe(firstMeta.instanceId);
  expect(await ensurePersistentInstanceId(dataDir, 'yuri')).toBe(firstMeta.instanceId);
});
