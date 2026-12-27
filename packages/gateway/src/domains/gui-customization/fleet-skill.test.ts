import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { GatewayRouter } from '../../core/router.ts';
import { createYuriContactTools } from '../assistants/yuri-tools.ts';
import { FLEET_SKILL_PATH, registerFleetSkill, type FleetSkillAdapter } from './fleet.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { startGatewayServer } from '../../server.ts';

type GatewayServerHandle = Awaited<ReturnType<typeof startGatewayServer>>;

const execFileAsync = promisify(execFile);
const pixel = { mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' };
const gif = { mime: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' };

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

it('validates engine selection and binds the caller at both helper and assistant boundaries', async () => {
  const delegate = vi.fn<FleetSkillAdapter['delegate']>(async () => ({ id: 'job' }));
  const fleet = { delegate, listFleet: vi.fn(), fileOnHost: vi.fn(), execOnHost: vi.fn(), getStatus: vi.fn(), cancel: vi.fn() };
  const router = registerFleetSkill(new GatewayRouter(), {
    fleet, verifyCallerAuth: ctx => ctx.headers.has('x-test-auth'),
    createClient: () => ({ session: { get: async () => null } }),
  });
  const helper = (engine: string, auth = true, images: unknown = [pixel]) => Effect.runPromise(router.handle(new Request(`http://127.0.0.1:1234${FLEET_SKILL_PATH}`, {
    method: 'POST', headers: auth ? { 'x-test-auth': '1' } : {},
    body: JSON.stringify({ sessionID: 'ses_parent', operation: 'delegate', input: { host: 'self', task: 'check', engine, images } }),
  })));
  expect((await helper('codex', false)).status).toBe(403);
  expect((await helper('unknown')).status).toBe(400);
  expect((await helper('codex', true, [{ ...pixel, path: '/outside' }])).status).toBe(400);
  expect((await helper('codex')).status).toBe(200);
  expect(delegate.mock.calls[0]?.slice(0, 2)).toEqual([{ host: 'self', task: 'check', engine: 'codex', images: [pixel] }, { parentKind: 'session', parentId: 'ses_parent' }]);
  const tools = createYuriContactTools({ fleet, assistantID: 'a' });
  const directory = { host: 'worker', directory: '/project' };
  await tools.find(t => t.name === 'fleet_list')!.execute('list', directory);
  expect(fleet.listFleet).toHaveBeenCalledWith(directory);
  const tool = tools.find(t => t.name === 'remote_delegate')!;
  const input = { ...directory, task: 'check', engine: 'acp-remote-only', model: 'provider/native-v1', images: [pixel] };
  expect(await tool.execute('id', { ...input, images: [{ uri: 'file:///outside' }] })).toMatchObject({ isError: true });
  expect(await tool.execute('id', { ...input, engine: 'unknown' })).toMatchObject({ isError: true });
  expect(await tool.execute('id', { ...input, mode: 'assistant' })).toMatchObject({ isError: true });
  expect(await tool.execute('id', input)).toMatchObject({ details: { id: 'job' } });
  expect(delegate.mock.calls[1]?.slice(0, 2)).toEqual([input, expect.objectContaining({ parentKind: 'assistant', parentId: 'a' })]);
  expect(delegate).toHaveBeenCalledTimes(2);
});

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

  it('probes real remote gateway, persists annotations, runs host_exec and async/sync remote_delegate across two live gateways', async () => {
    const remoteDir = makeTempDir('yuri-fleet-remote-');
    const hubDir = makeTempDir('yuri-fleet-hub-');
    tempDirs.push(remoteDir, hubDir);

    // 1. Start a real Remote Gateway (runtime: 'ssh-remote', builtin OpenCode)
    const remote = await startGatewayServer({
      runtime: 'ssh-remote',
      runtimeOptions: { turnExecutor: async turn => {
        if (turn.prompt.files?.length) {
          turn.emitImage(pixel.mime, pixel.data);
          if (turn.prompt.files.length === 2) return;
        }
        await turn.emitText('verified remote result');
      } },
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

    // 3. Probe remote host from Hub -> captures remote MachineProfile + fleet capabilities
    const probeRes = await fetch(`${hubOrigin}/api/hosts/ssh-remote-box/probe`, { method: 'POST' });
    expect(probeRes.status).toBe(200);
    const probeData = (await probeRes.json()) as {
      hostId: string;
      machine?: { os: string; arch: string; hostname: string; cpuCores: number };
      fleetCapabilities?: { hostExec?: boolean; sessionWait?: boolean };
    };
    expect(probeData.hostId).toBe('ssh-remote-box');
    expect(probeData.machine?.os).toBe(process.platform);
    expect(probeData.machine?.arch).toBe(process.arch);
    expect(probeData.fleetCapabilities).toEqual({ hostExec: true, hostFiles: true, sessionWait: true });

    // 4. Configure tags, alias, description, agentAccess='full' on remote host and self
    const patchRemote = await fetch(`${hubOrigin}/api/hosts/ssh-remote-box/metadata`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        alias: 'gpu-box',
        tags: ['linux', 'gpu', 'cuda'],
        description: 'Dedicated build and GPU test box',
        agentAccess: 'full',
        defaultWorkdir: remoteDir,
      }),
    });
    expect(patchRemote.status).toBe(200);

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

    // 5. GET /api/hosts/fleet reflects both self & remote with persisted profile & annotations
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
    const remoteNode = fleet.hosts.find((h) => h.id === 'ssh-remote-box');
    expect(remoteNode).toBeDefined();
    expect(remoteNode?.annotations.alias).toBe('gpu-box');
    expect(remoteNode?.annotations.tags).toEqual(['linux', 'gpu', 'cuda']);
    expect(remoteNode?.annotations.agentAccess).toBe('full');
    expect(remoteNode?.machine?.os).toBe(process.platform);

    // 6. Direct host_exec on remote via alias 'gpu-box' (over HTTP to remote /api/yuri/host/exec)
    const execRes = await fetch(`${hubOrigin}/api/hosts/gpu-box/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'printf "hello-from-remote-exec"', cwd: remoteDir }),
    });
    expect(execRes.status).toBe(200);
    const execJson = (await execRes.json()) as { ok: boolean; exitCode: number; stdout: string };
    expect(execJson.ok).toBe(true);
    expect(execJson.exitCode).toBe(0);
    expect(execJson.stdout).toBe('hello-from-remote-exec');

    const script = await fetch(`${hubOrigin}/api/yuri/scripts/run?wait=1`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: `
        const f = yuri.fleet, a = { host: 'gpu-box', path: 'sample dir/demo.txt' };
        const write = await f.write({ ...a, content: 'one\\n二' });
        const edit = await f.edit({ ...a, edits: [{ oldText: 'one', newText: 'ONE' }] });
        const grep = await f.grep({ ...a, path: 'sample dir', pattern: '^one', include: '*.txt', ignoreCase: true });
        return { write, edit, grep, read: await f.read({ ...a, offset: 2 }) };
      ` }),
    });
    expect(await script.json()).toMatchObject({ run: { status: 'success', result: {
      write: { bytes: 7 }, edit: { replacements: 1 }, read: { text: '二' },
      grep: { text: expect.stringContaining('demo.txt:1:ONE'), truncated: false },
    } } });
    expect(fs.readFileSync(path.join(remoteDir, 'sample dir/demo.txt'), 'utf8')).toBe('ONE\n二');
    expect(fs.existsSync(path.join(hubDir, 'sample dir/demo.txt'))).toBe(false);
    const setRemoteAccess = (agentAccess: string) => fetch(`${remoteOrigin}/api/hosts/self/metadata`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agentAccess }),
    });
    expect((await setRemoteAccess('delegate')).ok).toBe(true);
    const blocked = await fetch(`${remoteOrigin}/api/yuri/host/write`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: remoteDir, path: 'sample dir/demo.txt', content: 'blocked' }),
    });
    expect(blocked.status).toBe(403);
    expect(fs.readFileSync(path.join(remoteDir, 'sample dir/demo.txt'), 'utf8')).toBe('ONE\n二');
    expect((await setRemoteAccess('full')).ok).toBe(true);

    // 7. Verify remote_delegate (sync) creates a session on Remote, runs, and returns a delegation record
    const delRes = await fetch(`${hubOrigin}/api/yuri/delegations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: 'gpu-box',
        prompt: 'Confirm remote delegation works',
        mode: 'coding-agent',
        directory: remoteDir,
        wait: 'sync',
        launchKey: 'e2e-sync-test-1',
      }),
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as {
      delegation: {
        id: string;
        hostId: string;
        hostAlias?: string;
        remoteSessionId?: string;
        status: string;
        report?: { reply: string };
      };
    };
    expect(delJson.delegation.hostId).toBe('ssh-remote-box');
    expect(delJson.delegation.hostAlias).toBe('gpu-box');
    expect(delJson.delegation.remoteSessionId).toBeTruthy();
    expect(delJson.delegation.status).toBe('completed');
    expect(delJson.delegation.report?.reply).toBe('verified remote result');

    const projectedFiles = async (session: string, id: string, role: string) => {
      const message = await fetch(`${remoteOrigin}/api/session/${session}/message/${id}`);
      expect(message.status).toBe(200);
      const { info, parts } = await message.json();
      expect(info).toMatchObject({ id, role });
      return parts.filter((part: { type: string }) => part.type === 'file').map(({ url }: { url: string }) => {
        const match = /^data:(image\/[^;]+);base64,(.+)$/.exec(url);
        expect(match).toBeTruthy();
        return { mime: match![1], bytes: Buffer.from(match![2]!, 'base64') };
      });
    };
    const sendImages = async (images: typeof pixel[], delegationId?: string) => {
      const response = await fetch(`${hubOrigin}/api/yuri/delegations`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ host: 'gpu-box', directory: remoteDir, prompt: 'inspect', wait: 'sync', images, delegationId }),
      });
      expect(response.status).toBe(200);
      const { delegation } = await response.json();
      for (const image of images) expect(JSON.stringify(delegation)).not.toContain(image.data);
      expect(delegation.status).toBe('completed');
      expect(await projectedFiles(delegation.remoteSessionId, delegation.remoteMessageId, 'user')).toEqual(
        images.map(image => ({ mime: image.mime, bytes: Buffer.from(image.data, 'base64') })),
      );
      expect(delegation.report.artifactsUnavailable).toBeUndefined();
      expect(delegation.report.artifacts).toEqual([{ messageID: delegation.report.messageID, fileIndex: 0, mime: pixel.mime }]);
      const artifact = delegation.report.artifacts[0];
      const files = await projectedFiles(delegation.remoteSessionId, artifact.messageID, 'assistant');
      expect(files[artifact.fileIndex]).toEqual({ mime: pixel.mime, bytes: Buffer.from(pixel.data, 'base64') });
      return delegation;
    };
    const first = await sendImages([pixel]);
    const second = await sendImages([gif, pixel], first.id);
    expect(second.remoteSessionId).toBe(first.remoteSessionId);
    expect(second.report.messageID).not.toBe(first.report.messageID);

    // 8. Verify GET /api/yuri/delegations lists the persisted delegation
    const listRes = await fetch(`${hubOrigin}/api/yuri/delegations`);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { delegations: Array<{ id: string }> };
    expect(listJson.delegations.some((d) => d.id === delJson.delegation.id)).toBe(true);

    // 9. Verify remote /api/yuri/sessions/:id/wait responds cleanly over HTTP
    const waitRes = await fetch(
      `${remoteOrigin}/api/yuri/sessions/${encodeURIComponent(delJson.delegation.remoteSessionId!)}/wait?timeoutMs=1000`,
    );
    expect(waitRes.status).toBe(200);
    const waitJson = (await waitRes.json()) as { sessionID: string; status: string };
    expect(waitJson.sessionID).toBe(delJson.delegation.remoteSessionId);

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
