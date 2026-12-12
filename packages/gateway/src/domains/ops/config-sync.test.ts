import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayRouter } from '../../core/router.ts';
import {
  createConfigSyncReceiver,
  createDefaultCredentialsTransfer,
  createDefaultMagpieTransfer,
} from './config-sync.ts';

const tempDirs: string[] = [];
const mkTemp = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('config sync remote orchestration', () => {
  function createPeer(name: string) {
    const root = mkTemp(`yuri-sync-${name}-`);
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const router = new GatewayRouter();
    return { root, home, dataDir, router };
  }

  it('pushes and pulls selected files, removes primary group counterparts, strips local plugins, and persists run history', async () => {
    const local = createPeer('local');
    const remote = createPeer('remote');

    // Local has opencode.jsonc (with one npm plugin + one local plugin), AGENTS.md, skills/a.md, and ~/.agents/s.md
    fs.writeFileSync(
      path.join(local.home, '.config', 'opencode', 'opencode.jsonc'),
      JSON.stringify({ plugin: ['opencode-npm-pkg@1.0.0', './local-only.ts', '/abs/plugin.js'] }),
    );
    fs.writeFileSync(path.join(local.home, '.config', 'opencode', 'AGENTS.md'), 'local rules');
    fs.mkdirSync(path.join(local.home, '.config', 'opencode', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(local.home, '.config', 'opencode', 'skills', 'a.md'), 'skill-a');
    fs.mkdirSync(path.join(local.home, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(local.home, '.agents', 's.md'), 'agent-skill');

    // Remote has conflicting primary file opencode.json and its own AGENTS.md + commands/c.md
    fs.writeFileSync(path.join(remote.home, '.config', 'opencode', 'opencode.json'), '{"old":true}');
    fs.writeFileSync(path.join(remote.home, '.config', 'opencode', 'AGENTS.md'), 'remote rules');
    fs.mkdirSync(path.join(remote.home, '.config', 'opencode', 'commands'), { recursive: true });
    fs.writeFileSync(path.join(remote.home, '.config', 'opencode', 'commands', 'c.md'), 'remote-cmd');

    const remoteReceiver = createConfigSyncReceiver({
      home: remote.home,
      dataDir: remote.dataDir,
      credentials: createDefaultCredentialsTransfer({ home: remote.home, env: {} }),
      magpie: createDefaultMagpieTransfer({ home: remote.home, env: {} }),
    });
    remoteReceiver.register(remote.router);

    const peerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const req = new Request(`http://remote.test${parsed.pathname}${parsed.search}`, {
        method: init?.method ?? 'GET',
        headers: init?.headers,
        body: init?.body,
      });
      return Effect.runPromise(remote.router.handle(req));
    };

    const localReceiver = createConfigSyncReceiver({
      home: local.home,
      dataDir: local.dataDir,
      fetchImpl: peerFetch,
      remoteHostsAdapter: {
        prepareHost: async (hostId) => {
          if (hostId !== 'dev-1') throw Object.assign(new Error('host_unavailable'), { status: 404, code: 'host_unavailable' });
          return { baseUrl: 'http://remote.test', token: 'secret-token' };
        },
      },
      credentials: createDefaultCredentialsTransfer({ home: local.home, env: {} }),
      magpie: createDefaultMagpieTransfer({ home: local.home, env: {} }),
    });
    localReceiver.register(local.router);

    // 1. Inspect push (ssh:dev-1 normalizes to dev-1)
    const inspectPush = await localReceiver.inspectRemote('ssh:dev-1', 'push', 'ssh:dev-1');
    expect(inspectPush.destinationExisting).toEqual(expect.arrayContaining(['opencode.json', 'AGENTS.md']));
    expect(inspectPush.destinationAgentsRootExists).toBe(false);

    // 2. Apply push selecting opencode.jsonc + skills + agentsRoot (NOT AGENTS.md)
    const pushRes = await localReceiver.applyRemote(
      'ssh:dev-1',
      'push',
      {
        files: ['opencode.jsonc'],
        directories: ['skills'],
        agentsRoot: true,
        providerCredentials: false,
        magpie: false,
      },
      'ssh:dev-1',
    );
    expect(pushRes.ok).toBe(true);
    expect(pushRes.runs.length).toBe(1);
    expect(pushRes.runs[0]?.status).toBe('success');
    expect(pushRes.runs[0]?.direction).toBe('push');

    // Remote opencode.json counterpart was removed, opencode.jsonc arrived with local plugins stripped,
    // unselected AGENTS.md was untouched, skills & ~/.agents arrived.
    expect(fs.existsSync(path.join(remote.home, '.config', 'opencode', 'opencode.json'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(remote.home, '.config', 'opencode', 'opencode.jsonc'), 'utf8'))).toEqual({
      plugin: ['opencode-npm-pkg@1.0.0'],
    });
    expect(fs.readFileSync(path.join(remote.home, '.config', 'opencode', 'AGENTS.md'), 'utf8')).toBe('remote rules');
    expect(fs.readFileSync(path.join(remote.home, '.config', 'opencode', 'skills', 'a.md'), 'utf8')).toBe('skill-a');
    expect(fs.readFileSync(path.join(remote.home, '.agents', 's.md'), 'utf8')).toBe('agent-skill');

    // 3. Apply pull selecting commands directory from remote -> local
    const pullRes = await localReceiver.applyRemote(
      'ssh:dev-1',
      'pull',
      {
        files: [],
        directories: ['commands'],
        agentsRoot: false,
        providerCredentials: false,
        magpie: false,
      },
      'ssh:dev-1',
    );
    expect(pullRes.ok).toBe(true);
    expect(pullRes.runs.length).toBe(2);
    expect(pullRes.runs[0]?.direction).toBe('pull');
    expect(fs.readFileSync(path.join(local.home, '.config', 'opencode', 'commands', 'c.md'), 'utf8')).toBe('remote-cmd');
  });

  it('accepts base64-encoded JSON payload on PUT /put/:kind for text-only relay bridges', async () => {
    const peer = createPeer('b64');
    fs.writeFileSync(path.join(peer.home, '.config', 'opencode', 'AGENTS.md'), 'hello-b64');
    const receiver = createConfigSyncReceiver({ home: peer.home, dataDir: peer.dataDir });
    receiver.register(peer.router);

    const archive = await receiver.download('config', ['AGENTS.md']);
    fs.writeFileSync(path.join(peer.home, '.config', 'opencode', 'AGENTS.md'), 'mutated');

    await receiver.prepare({ files: ['AGENTS.md'] }, 'b64-run-1');
    const putRes = await Effect.runPromise(
      peer.router.handle(
        new Request('http://peer.test/api/yuri/config-sync/put/config?syncRunId=b64-run-1', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ encoding: 'base64', data: archive.toString('base64') }),
        }),
      ),
    );
    expect(putRes.status).toBe(200);
    await receiver.finalize('b64-run-1');
    expect(fs.readFileSync(path.join(peer.home, '.config', 'opencode', 'AGENTS.md'), 'utf8')).toBe('hello-b64');
  });
});
