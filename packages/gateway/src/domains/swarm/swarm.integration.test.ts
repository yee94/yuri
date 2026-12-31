import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { startGatewayServer, type GatewayServerController } from '../../server.ts';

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
  expect((await fetch(`${base}/permissions`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(503);
});

it('never promotes a paired client or the old relay to an account owner', async () => {
  const { gateway, base } = await start();
  const paired = await gateway.auth.clients.createClient({ clientKind: 'desktop', authMethod: 'pairing' });
  const local = await gateway.ensureDesktopLocalClientToken();
  for (const headers of [
    new Headers({ authorization: `Bearer ${paired.token}` }),
    new Headers({ 'x-yuri-relay-connection': 'legacy' }),
    new Headers({ authorization: 'Bearer invalid' }),
  ]) {
    expect((await fetch(`${base}/status`, { headers })).status).toBe(403);
    expect((await fetch(`${base}/account/approve`, { method: 'POST', headers })).status).toBe(403);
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
