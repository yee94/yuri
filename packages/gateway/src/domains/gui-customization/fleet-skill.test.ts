import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { startGatewayServer } from '../../server.ts';

type GatewayServerHandle = Awaited<ReturnType<typeof startGatewayServer>>;

const execFileAsync = promisify(execFile);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Fleet end-to-end (Hub + Remote Gateway + staged fleet.mjs + anti-loop)', () => {
  const handles: GatewayServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const h = handles.pop()!;
      await h.stop().catch(() => {});
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('never connects a retired SSH host to the standalone Fleet', async () => {
    const remoteDir = makeTempDir('yuri-fleet-remote-');
    const hubDir = makeTempDir('yuri-fleet-hub-');
    tempDirs.push(remoteDir, hubDir);

    // 1. Start a real Remote Gateway (runtime: 'ssh-remote', builtin OpenCode)
    const remote = await startGatewayServer({
      runtime: 'ssh-remote',
      runtimeOptions: { turnExecutor: async turn => { await turn.emitText('verified remote result'); } },
      opencodeMode: 'builtin',
      host: '127.0.0.1',
      port: 0,
      dataDir: remoteDir,
    });
    handles.push(remote);

    const remoteOrigin = `http://127.0.0.1:${remote.getPort()}`;

    // 2. Start a real Hub Gateway connected to Remote via remoteHostsAdapter
    const hub = await startGatewayServer({
      runtime: 'desktop',
      opencodeMode: 'builtin',
      host: '127.0.0.1',
      port: 0,
      dataDir: hubDir,
      remoteHostsAdapter: {
        listHosts: async () => [
          {
            id: 'ssh-remote-box',
            name: 'Remote Build Box',
            source: 'ssh',
            baseUrl: remoteOrigin,
          },
        ],
        prepareHost: async (hostId) => {
          if (hostId !== 'ssh-remote-box') throw new Error('host_unavailable');
          return { baseUrl: remoteOrigin };
        },
      },
    });
    handles.push(hub);

    const hubOrigin = `http://127.0.0.1:${hub.getPort()}`;

    // Persisted SSH entries must never be probed, routed or used as a fallback.
    const probe = await fetch(`${hubOrigin}/api/hosts/ssh-remote-box/probe`, { method: 'POST' });
    expect(probe.ok).toBe(false);
    for (const route of ['hosts/ssh-remote-box/exec', 'yuri/delegations']) {
      const result = await fetch(`${hubOrigin}/api/${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ host: 'ssh-remote-box', command: 'pwd', prompt: 'test', directory: remoteDir }),
      });
      expect(result.status).toBe(404);
    }
    const patchSelf = await fetch(`${hubOrigin}/api/hosts/self/metadata`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        alias: 'hub-mac',
        tags: ['macos', 'local'],
        description: 'Primary workstation',
        agentAccess: 'full',
      }),
    });
    expect(patchSelf.status).toBe(200);

    // Only the local profile remains visible.
    const fleetRes = await fetch(`${hubOrigin}/api/hosts/fleet`);
    expect(fleetRes.status).toBe(200);
    const fleet = (await fleetRes.json()) as {
      supported: boolean;
      hubId: string;
      self: { id: string; annotations: { alias?: string; tags: string[]; description: string } };
      hosts: Array<{
        id: string;
        state: string;
        machine?: { os: string };
        annotations: { alias?: string; tags: string[]; description: string; agentAccess: string; defaultWorkdir?: string };
      }>;
    };
    expect(fleet.supported).toBe(true);
    expect(fleet.self.id).toBe('self');
    expect(fleet.self.annotations.alias).toBe('hub-mac');
    expect(fleet.hosts).toEqual([]);
    // 10. Exercise staged fleet-client.mjs directly against Hub's /api/yuri/session-skills/fleet?
    // (Verify fleet-client.mjs syntax & direct execution guard)
    const fleetClientPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      'fleet-client.mjs',
    );
    const invalidRun = await execFileAsync(process.execPath, [fleetClientPath, 'invalid', 'describe']).catch(
      (e: { stdout?: string; stderr?: string; code?: number }) => e,
    );
    expect(invalidRun.stderr).toContain('Bound fleet helper failed');
  });
});
